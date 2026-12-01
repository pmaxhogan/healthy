/**
What `get_changes` answers with: the change log (`item_changes`), each change
joined to the item it is about, as that item's OWN tool would serve it.

### Detection time, never clinical time

Every change carries `at`, the instant the sync detected it, and `since` and
`cursor` filter on that alone. A result dated weeks ago that the sync first
saw this morning is a change of this morning -- which is the whole point: a
sync that was down for days, or an item whose clinical date is old, cannot
make a change fall outside the window it was detected in.

### Through the item's own policy

A change is reported only when its item survives the policy of the tool that
serves it, exactly as that tool would apply it (the tool rule, resource and
health-system rules, field rules, withheld reference names): its `label`,
`status` and ids are read from the FILTERED item, so a change cannot carry a
value its item's own tool would withhold. A type with no tool of its own
(Specimen, an Observation outside the lab, vital-sign and social-history
categories) cannot be judged that way and is left out, with a count in
`changes_without_tool:<type>:<n>`. A change whose item is no longer stored (it left
the cache) is reported with `found: false` and nothing read from the item.
The answer then goes through `respond()` under `get_changes`' own name, so
the owner's rules on this tool apply on top.

### One item, one report

A message several portals list, and a visit several organisations' records
carry, are each answered once by their own tools (`message-items.ts`,
`appointment-items.ts`). A change is reported only when it was detected on the
copy those tools answer with (for a visit, the copy or a same-health-system
twin it absorbed), so one message's arrival seen by two portals is one change.
The rule looks at the change alone, never at its neighbours, so it decides the
same way on every page of a cursor walk.

Pure apart from `ToolDeps`: no bindings.
*/

import {
  PORTAL_DOCUMENT_TYPE,
  PORTAL_MESSAGE_TYPE,
  PORTAL_ORDER_TYPE,
  PORTAL_REFERRAL_TYPE,
  PORTAL_VISIT_TYPE,
} from "../db/item-vocabulary.ts";
import { statusFieldOf } from "../fhir/change-facts.ts";
import { toIso } from "../lib/time.ts";
import { applyPolicy } from "../policy/filter.ts";
import { isToolDenied } from "../policy/rules.ts";

import { collectAppointments } from "./appointment-items.ts";
import { collect } from "./collect.ts";
import { LABORATORY, SOCIAL_HISTORY, VITAL_SIGNS, hasCategory } from "./match.ts";
import { collectMessages } from "./message-items.ts";
import { collectPage } from "./portal-page-items.ts";

import type { RawEntry } from "../policy/filter.ts";
import type { PolicyRules } from "../policy/rules.ts";
import type { ChangeLogEntry, HealthSystemInfo, PortalPageName, ToolDeps } from "./deps.ts";
import type * as fhir4 from "fhir/r4";

export const CHANGES_TOOL = "get_changes";

/** The tool that serves each tracked FHIR type. Observation is decided by category. */
const FHIR_TOOLS: ReadonlyMap<string, string> = new Map([
  ["Patient", "get_patient_profile"],
  ["Encounter", "get_encounters"],
  ["Condition", "get_conditions"],
  ["MedicationRequest", "get_medications"],
  ["MedicationDispense", "get_medication_fills"],
  ["AllergyIntolerance", "get_allergies"],
  ["Immunization", "get_immunizations"],
  ["Procedure", "get_procedures"],
  ["DiagnosticReport", "get_diagnostic_reports"],
  ["DocumentReference", "get_documents"],
  ["CarePlan", "get_care_plans"],
  ["CareTeam", "get_care_team"],
  ["Goal", "get_goals"],
  ["Device", "get_devices"],
  ["Coverage", "get_coverage"],
  ["ServiceRequest", "get_service_requests"],
]);

const MESSAGES_TOOL = "get_messages";
const APPOINTMENTS_TOOL = "get_appointments";

/** The resource type a portal item is served (and judged) as. */
const PORTAL_RESOURCE_TYPES: ReadonlyMap<string, string> = new Map([
  [PORTAL_MESSAGE_TYPE, "Communication"],
  [PORTAL_VISIT_TYPE, "Encounter"],
  [PORTAL_REFERRAL_TYPE, "ServiceRequest"],
  [PORTAL_ORDER_TYPE, "ServiceRequest"],
  [PORTAL_DOCUMENT_TYPE, "DocumentReference"],
]);

/**
The portal's list pages: each item type's page, the tool that serves it, the
field its status is served in, and the label its change carries -- read from
the policy-filtered item, never a person's name.
*/
const PORTAL_PAGES: ReadonlyMap<
  string,
  {
    page: PortalPageName;
    tool: string;
    statusField: string;
    label: (item: Record<string, unknown>) => string | null;
  }
> = new Map([
  [
    PORTAL_REFERRAL_TYPE,
    {
      page: "referrals",
      tool: "get_referrals",
      statusField: "status",
      // What the referral is for; a referral's sides name people, so never them.
      label: (item) => textOf(own(item, "specialty")) ?? null,
    },
  ],
  [
    PORTAL_ORDER_TYPE,
    {
      page: "orders",
      tool: "get_portal_orders",
      statusField: "status",
      label: (item) => textOf(own(item, "name")) ?? null,
    },
  ],
  [
    PORTAL_DOCUMENT_TYPE,
    {
      page: "documents",
      tool: "get_portal_documents",
      statusField: "unread",
      label: (item) => labelOf(item, PORTAL_DOCUMENT_TYPE),
    },
  ],
]);

/** The resource type the policy judges a change of this item type as. */
export function resourceTypeOfItem(itemType: string): string {
  return PORTAL_RESOURCE_TYPES.get(itemType) ?? itemType;
}

/** The tool an Observation is served by, from its category; null when none serves it. */
function observationTool(item: Record<string, unknown>, resource: unknown): string | null {
  const categories = Array.isArray(item.category) ? (item.category as string[]) : [];
  const typed = resource as fhir4.FhirResource;
  if (hasCategory(typed, categories, LABORATORY)) return "get_lab_results";
  if (hasCategory(typed, categories, VITAL_SIGNS)) return "get_vitals";
  return hasCategory(typed, categories, SOCIAL_HISTORY) ? "get_social_history" : null;
}

/** A change, before `respond()`: the item, and the seq it is cut and paged by. */
export interface ChangeRow {
  seq: number;
  item: Record<string, unknown>;
}

/** The item a change is about, as its own tool released it. */
interface Resolution {
  /** The filtered item, or null when the item is no longer stored. */
  item: Record<string, unknown> | null;
  tool: string;
  /** The type's status field in the item (null: the status is never carried). */
  statusField: string | null;
  /** The answer's health system: the copy the tools answer with. */
  healthSystem: string;
  healthSystemId: string;
  /** Ids of the item, as its own tool reports them. */
  ids: Record<string, unknown>;
  /** The change's label, when the type has its own rule for it (see `PORTAL_PAGES`). */
  label?: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function own(item: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(item, key) ? Reflect.get(item, key) : undefined;
}

/** A label value: a string, or a concept's text or display. */
function textOf(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim() !== "") return value;
  if (!isRecord(value)) return undefined;
  for (const key of ["text", "display", "name"]) {
    const found = own(value, key);
    if (typeof found === "string" && found.trim() !== "") return found;
  }
  return undefined;
}

/** The keys a short label is taken from, in order. Never a person's name. */
const LABEL_KEYS = [
  "subject",
  "code",
  "medication",
  "substance",
  "vaccine",
  "visitType",
  "description",
  "title",
  "type",
  "class",
] as const;

/** A short label from the policy-filtered item, or null when none of its fields gives one. */
function labelOf(item: Record<string, unknown> | null, itemType: string): string | null {
  // The profile's obvious label is the patient's name: not something a change list repeats.
  if (item === null || itemType === "Patient") return null;
  for (const key of LABEL_KEYS) {
    const found = textOf(own(item, key));
    if (found !== undefined) return found;
  }
  return null;
}

/** Run one item through one tool's policy on its own: the item it releases, or null. */
function released(
  rules: PolicyRules,
  tool: string,
  item: Record<string, unknown>,
  source: RawEntry | undefined,
  warnings: Set<string>,
): Record<string, unknown> | null {
  const filtered = applyPolicy({
    tool,
    items: [item],
    sources: source === undefined ? [] : [source],
    rules,
  });
  for (const warning of filtered.warnings) warnings.add(warning);
  if (filtered.denied) return null;
  const [kept] = filtered.items;
  return isRecord(kept) ? kept : null;
}

function locate(healthSystemId: string, key: string): string {
  return `${healthSystemId}\u{0}${key}`;
}

interface ResolveInput {
  deps: ToolDeps;
  all: readonly HealthSystemInfo[];
  selected: readonly HealthSystemInfo[];
  rules: PolicyRules;
  warnings: Set<string>;
}

/** What one stored item resolves to, before its own tool's policy. */
interface Candidate {
  item: Record<string, unknown>;
  source: RawEntry | undefined;
  /** The tool that serves it; null when none does. */
  tool: string | null;
  statusField: string;
  /** Its ids, read from the item AFTER the policy. */
  ids: (kept: Record<string, unknown>) => Record<string, unknown>;
  /** Its label, read from the item AFTER the policy; absent: `labelOf`. */
  label?: (kept: Record<string, unknown>) => string | null;
}

/** What became of one change: resolved, left out for want of a tool, or hidden by the policy. */
type Outcome =
  { kind: "resolved"; resolution: Resolution } | { kind: "untooled" } | { kind: "hidden" };

const UNTOOLED: Outcome = { kind: "untooled" };
const HIDDEN: Outcome = { kind: "hidden" };

/** Nothing to say about a change whose item is not among the candidates. */
const hideMissing = (): Outcome => HIDDEN;

/** Every change's outcome, by seq. */
type Resolved = Map<number, Outcome>;

/**
Run each change's candidate through its tool's policy. A change with no
candidate is reported by `missing`, which decides what an item that is no
longer stored may say (or returns undefined to drop the change).
*/
function resolveCandidates(
  input: ResolveInput,
  entries: readonly ChangeLogEntry[],
  candidates: ReadonlyMap<string, Candidate>,
  missing: (entry: ChangeLogEntry) => Outcome,
): Resolved {
  const out: Resolved = new Map();
  for (const entry of entries) {
    const candidate = candidates.get(locate(entry.healthSystemId, entry.itemKey));
    out.set(entry.seq, candidate === undefined ? missing(entry) : judged(input, candidate));
  }
  return out;
}

/** One candidate through its tool's policy. */
function judged(input: ResolveInput, candidate: Candidate): Outcome {
  if (candidate.tool === null) return UNTOOLED;
  const kept = released(
    input.rules,
    candidate.tool,
    candidate.item,
    candidate.source,
    input.warnings,
  );
  if (kept === null) return HIDDEN;
  const healthSystem = own(kept, "healthSystem");
  const healthSystemId = own(kept, "healthSystemId");
  return {
    kind: "resolved",
    resolution: {
      item: kept,
      tool: candidate.tool,
      statusField: candidate.statusField,
      healthSystem: typeof healthSystem === "string" ? healthSystem : "",
      healthSystemId: typeof healthSystemId === "string" ? healthSystemId : "",
      ids: candidate.ids(kept),
      ...(candidate.label !== undefined && { label: candidate.label(kept) }),
    },
  };
}

/** The changed items' stored keys, per health system. */
function keysByHealthSystem(entries: readonly ChangeLogEntry[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const entry of entries) {
    const keys = out.get(entry.healthSystemId) ?? [];
    keys.push(entry.itemKey);
    out.set(entry.healthSystemId, keys);
  }
  return out;
}

/** Every change of one FHIR type, resolved through its own tool. */
async function resolveFhir(
  input: ResolveInput,
  itemType: string,
  entries: readonly ChangeLogEntry[],
): Promise<Resolved> {
  const fixedTool = FHIR_TOOLS.get(itemType);
  if (fixedTool === undefined && itemType !== "Observation") {
    return new Map(entries.map((entry) => [entry.seq, UNTOOLED]));
  }
  const involved = new Set(entries.map((entry) => entry.healthSystemId));
  const collected = await collect(
    input.deps,
    input.selected.filter((healthSystem) => involved.has(healthSystem.id)),
    { specs: [{ resourceType: itemType, keys: keysByHealthSystem(entries) }] },
  );
  const candidates = new Map<string, Candidate>();
  for (const [index, item] of collected.items.entries()) {
    const key = collected.keys.at(index);
    const healthSystemId = own(item, "healthSystemId");
    if (key === undefined || typeof healthSystemId !== "string") continue;
    const source = collected.sources.at(index);
    candidates.set(locate(healthSystemId, key), {
      item,
      source,
      tool: fixedTool ?? observationTool(item, source?.resource),
      statusField: statusFieldOf(itemType),
      ids: (kept) => ({ id: own(kept, "id") ?? null }),
    });
  }
  const names = new Map(input.selected.map((healthSystem) => [healthSystem.id, healthSystem]));
  // Left the cache: reported with nothing read from the item, and only when the
  // type's own tool may name it at all.
  const missing = (entry: ChangeLogEntry): Outcome => {
    const healthSystem = names.get(entry.healthSystemId);
    if (healthSystem === undefined) return HIDDEN;
    if (fixedTool === undefined) return UNTOOLED;
    if (isToolDenied(input.rules, fixedTool)) return HIDDEN;
    return {
      kind: "resolved",
      resolution: {
        item: null,
        tool: fixedTool,
        statusField: null,
        healthSystem: healthSystem.displayName,
        healthSystemId: healthSystem.id,
        ids: {},
      },
    };
  };
  return resolveCandidates(input, entries, candidates, missing);
}

/** Every message change, resolved through `get_messages`' own dedupe and policy. */
async function resolveMessages(
  input: ResolveInput,
  entries: readonly ChangeLogEntry[],
): Promise<Resolved> {
  const collected = await collectMessages(input.deps, input.all, input.selected, input.rules, {});
  // The copy each message is answered with, by its public id.
  const answered = new Map<string, number>();
  for (const [index, item] of collected.items.entries()) {
    const id = own(item, "id");
    if (typeof id === "string") answered.set(id, index);
  }
  // A change is reported from the copy the tools answer with, and only from it.
  const candidates = new Map<string, Candidate>();
  const involved = new Set(entries.map((entry) => entry.healthSystemId));
  const healthSystems = input.selected.filter((healthSystem) => involved.has(healthSystem.id));
  for (const healthSystem of healthSystems) {
    const records = await input.deps.portalMessages(healthSystem.id);
    for (const record of records) {
      if (record.key === undefined) continue;
      const index = answered.get(record.messageId);
      if (index === undefined) continue;
      const item = collected.items.at(index);
      if (item?.healthSystemId !== healthSystem.id) continue;
      candidates.set(locate(healthSystem.id, record.key), {
        item,
        source: collected.sources.at(index),
        tool: MESSAGES_TOOL,
        statusField: "unread",
        ids: (kept) => ({ id: own(kept, "id") ?? null, threadId: own(kept, "threadId") ?? null }),
      });
    }
  }
  return resolveCandidates(input, entries, candidates, hideMissing);
}

/** Every portal-visit change, resolved through `get_appointments`' own merge and policy. */
async function resolveVisits(
  input: ResolveInput,
  entries: readonly ChangeLogEntry[],
  denied: readonly HealthSystemInfo[],
): Promise<Resolved> {
  const collected = await collectAppointments(input.deps, input.selected, {
    denied,
    order: "asc",
  });
  // Each stored visit's answer, when that answer stands for it as its own copy:
  // itself, or the same health system's Encounter that absorbed it.
  const candidates = new Map<string, Candidate>();
  for (const [index, item] of collected.items.entries()) {
    const origins = collected.origins.at(index) ?? [];
    const primary = origins.at(0)?.healthSystemId;
    const ownCopies = origins.filter(
      (origin) => origin.itemType === PORTAL_VISIT_TYPE && origin.healthSystemId === primary,
    );
    for (const origin of ownCopies) {
      candidates.set(locate(origin.healthSystemId, origin.key), {
        item,
        source: collected.sources.at(index),
        tool: APPOINTMENTS_TOOL,
        statusField: "status",
        ids: (kept) => ({ id: own(kept, "encounterId") ?? own(kept, "csn") ?? null }),
      });
    }
  }
  return resolveCandidates(input, entries, candidates, hideMissing);
}

/**
Every change of one portal list page's type, resolved through that page's own
tool: the same items, the same policy. An item's `id` there is its stored key,
which is what the log names. A change whose item is not served (its health
system or type denied, or the row gone) says nothing.
*/
async function resolvePortalPage(
  input: ResolveInput,
  itemType: string,
  entries: readonly ChangeLogEntry[],
): Promise<Resolved> {
  const spec = PORTAL_PAGES.get(itemType);
  if (spec === undefined) return new Map(entries.map((entry) => [entry.seq, UNTOOLED]));
  const involved = new Set(entries.map((entry) => entry.healthSystemId));
  const collected = await collectPage(
    input.deps,
    spec.page,
    input.selected.filter((healthSystem) => involved.has(healthSystem.id)),
    input.rules,
    {},
  );
  const candidates = new Map<string, Candidate>();
  for (const [index, item] of collected.items.entries()) {
    const id = own(item, "id");
    const healthSystemId = own(item, "healthSystemId");
    if (typeof id !== "string" || typeof healthSystemId !== "string") continue;
    candidates.set(locate(healthSystemId, id), {
      item,
      source: collected.sources.at(index),
      tool: spec.tool,
      statusField: spec.statusField,
      ids: (kept) => ({ id: own(kept, "id") ?? null }),
      label: spec.label,
    });
  }
  return resolveCandidates(input, entries, candidates, hideMissing);
}

/** The change item `get_changes` hands `respond()`. */
function changeItem(entry: ChangeLogEntry, resolution: Resolution): Record<string, unknown> {
  const { item } = resolution;
  // A status the item's own tool withholds is withheld here too.
  const statusShown =
    item !== null && resolution.statusField !== null && Object.hasOwn(item, resolution.statusField);
  const stamp = (key: string): unknown => {
    const value = item === null ? undefined : own(item, key);
    return typeof value === "string" ? value : null;
  };
  return {
    changeId: `chg_${String(entry.seq)}`,
    type: entry.itemType,
    resourceType: resourceTypeOfItem(entry.itemType),
    ...resolution.ids,
    healthSystem: resolution.healthSystem,
    healthSystemId: resolution.healthSystemId,
    label: resolution.label === undefined ? labelOf(item, entry.itemType) : resolution.label,
    kind: entry.kind,
    status: statusShown ? entry.status : null,
    previousStatus: statusShown ? entry.previousStatus : null,
    at: toIso(entry.at),
    firstSeenAt: stamp("firstSeenAt"),
    lastChangedAt: stamp("lastChangedAt"),
    tool: resolution.tool,
    found: item !== null,
  };
}

function resolveType(
  input: ResolveInput,
  itemType: string,
  entries: readonly ChangeLogEntry[],
  denied: readonly HealthSystemInfo[],
): Promise<Resolved> {
  if (itemType === PORTAL_MESSAGE_TYPE) return resolveMessages(input, entries);
  if (PORTAL_PAGES.has(itemType)) return resolvePortalPage(input, itemType, entries);
  return itemType === PORTAL_VISIT_TYPE
    ? resolveVisits(input, entries, denied)
    : resolveFhir(input, itemType, entries);
}

export interface ResolvedChanges {
  rows: ChangeRow[];
  /** Changes left out because no tool serves their item, by item type. */
  untooled: Map<string, number>;
  warnings: string[];
}

/**
Join log entries to their items, through each item's own tool. `entries` are
already narrowed to the caller's health systems, types and kinds; the result
is oldest first.
*/
export async function resolveChanges(
  deps: ToolDeps,
  scope: {
    all: readonly HealthSystemInfo[];
    selected: readonly HealthSystemInfo[];
    denied: readonly HealthSystemInfo[];
    rules: PolicyRules;
  },
  entries: readonly ChangeLogEntry[],
): Promise<ResolvedChanges> {
  const warnings = new Set<string>();
  const input: ResolveInput = { deps, ...scope, warnings };
  const resolutions: Resolved = new Map();
  const itemTypes = new Set(entries.map((entry) => entry.itemType));
  for (const itemType of itemTypes) {
    const list = entries.filter((entry) => entry.itemType === itemType);
    const resolved = await resolveType(input, itemType, list, scope.denied);
    for (const [seq, resolution] of resolved) resolutions.set(seq, resolution);
  }
  const untooled = new Map<string, number>();
  const rows: ChangeRow[] = [];
  for (const entry of entries) {
    const outcome = resolutions.get(entry.seq);
    if (outcome?.kind === "untooled") {
      untooled.set(entry.itemType, (untooled.get(entry.itemType) ?? 0) + 1);
    }
    if (outcome?.kind !== "resolved") continue;
    rows.push({ seq: entry.seq, item: changeItem(entry, outcome.resolution) });
  }
  rows.sort((a, b) => a.seq - b.seq);
  return { rows, untooled, warnings: [...warnings] };
}

/**
What a cursor carries: the last seq considered, and where the window it
continues starts (unix seconds) -- the time the previous answer was made when
it was complete, or that answer's own window start when `limit` cut it -- so
the next call's gap warnings judge the right stretch of time.
*/
export interface ChangeCursor {
  seq: number;
  from: number;
}

const CURSOR_PREFIX = "c1.";

export function encodeCursor(cursor: ChangeCursor): string {
  return `${CURSOR_PREFIX}${String(cursor.seq)}.${String(cursor.from)}`;
}

/** The cursor, or null when the string is not one this tool issued. */
export function decodeCursor(value: string): ChangeCursor | null {
  if (!value.startsWith(CURSOR_PREFIX)) return null;
  const parts = value.slice(CURSOR_PREFIX.length).split(".");
  if (parts.length !== 2) return null;
  const [seqText = "", fromText = ""] = parts;
  return !/^\d{1,15}$/u.test(seqText) || !/^\d{1,12}$/u.test(fromText)
    ? null
    : { seq: Number(seqText), from: Number(fromText) };
}
