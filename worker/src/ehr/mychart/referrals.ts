/**
Referrals: the portal's list, and each referral's details.

[confirmed from capture] `listReferrals` answers every referral in one call --
no paging was seen -- and `getReferralDetails` one referral
by the list's `internalId` token. Neither has an unread flag, and neither is a
page the portal marks anything read from.

What the portal does not show: the details carry `authorizations: []` and the
list says `canSeeAuthorizations: false` on every portal captured, so whether an
insurer approved a referral is not on the referral at all. Prior-authorization
paperwork, where the health system sends it, arrives as a scanned document in
My Documents (`documents.ts`). `authorizationVisible` passes the portal's own
flag on so a caller is told, not left to infer it from an empty list.

The status is a number. Two values are confirmed (2 Open, 6 Closed); any other
is kept as its digits, with the portal's own word for it, so nothing is guessed.
*/

import { AppError } from "../../lib/errors.ts";

import {
  DetailPace,
  OPEN_EVERYTHING,
  addGap,
  bool,
  calendarDate,
  detailOrder,
  identitiesOf,
  isRecord,
  listComplete,
  listDigestOf,
  optional,
  own,
  records,
  str,
  strings,
  tiebreakOf,
} from "./pages.ts";
import { PATHS } from "./wire.ts";

import type { DetailPlan, DetailState, Json, PageGap, PageLoad, PagePost } from "./pages.ts";

/** The referral statuses whose meaning a capture confirmed. Anything else keeps its digits. */
const REFERRAL_STATUS_WORDS: ReadonlyMap<string, string> = new Map([
  ["2", "open"],
  ["6", "closed"],
]);

/** A status as a word: `open`, `closed`, `code_<digits>` for an unconfirmed one, or `unknown`. */
export function referralStatusWord(statusCode: string): string {
  return statusCode === ""
    ? "unknown"
    : (REFERRAL_STATUS_WORDS.get(statusCode) ?? `code_${statusCode}`);
}

/** One side of a referral: who and where. Every field optional; the portal fills few. */
export interface ReferralParty {
  /** The clinician's name. */
  name?: string;
  /** The clinician's specialty. */
  specialty?: string;
  department?: string;
  /** The department's specialty. */
  departmentSpecialty?: string;
  facility?: string;
}

/** One service a referral is for: `code` when it starts with one (a CPT), and the text. */
interface ReferralService {
  code?: string;
  description: string;
}

export interface PortalReferral {
  /** `rfl:<referral number>`, or a content digest when the portal gave no number. */
  identity: string;
  /** Digest of the list entry: when it moves, the details are read again. */
  listDigest: string;
  /** The health system's referral number. */
  referralNumber?: string;
  /** The portal's numeric status, as digits; "" when it sent none. */
  statusCode: string;
  /** The portal's own word for the status. */
  statusText?: string;
  /** ISO dates. */
  createdOn?: string;
  validFrom?: string;
  validThrough?: string;
  referredBy?: ReferralParty;
  referredTo?: ReferralParty;
  /** The referral's type, which the portal fills with the specialty it is for. */
  specialty?: string;
  networkStatus?: string;
  services?: ReferralService[];
  /** Whether the portal shows authorizations for referrals at all (its own flag). */
  authorizationVisible: boolean;
  /** How many authorizations the details listed; absent when the details were not read. */
  authorizationCount?: number;
  /** True when this load read the referral's details. */
  detailed: boolean;
  /**
  This load's details call failed, with this code. Read by storage to hold
  the next attempt back for a day; never stored in the payload.
  */
  detailsError?: string;
  /**
  This load's details call is the one the portal refused or failed, which
  stopped the details: a strike for storage to count. Never stored either.
  */
  detailsStopper?: string;
}

/** A service string: `"12345 - What it is"` -> code and description. */
const SERVICE = /^([0-9A-Z]{4,7})\s+-\s+(\S.*)$/u;

function parseService(text: string): ReferralService {
  const match = SERVICE.exec(text);
  return match?.[1] === undefined || match[2] === undefined
    ? { description: text }
    : { code: match[1], description: match[2].trim() };
}

function party(fields: ReferralParty): ReferralParty | undefined {
  return Object.keys(fields).length === 0 ? undefined : fields;
}

/** What the list itself says about one side. */
function listParty(name: string, facility = ""): ReferralParty | undefined {
  return party({ ...optional("name", name), ...optional("facility", facility) });
}

/** One side as the details report it. */
function detailParty(side: unknown): ReferralParty | undefined {
  const place = own(side, "placeOfService");
  const provider = own(side, "provider");
  return party({
    ...optional("name", str(provider, "name")),
    ...optional("specialty", str(provider, "primarySpecialty")),
    ...optional("department", str(place, "department")),
    ...optional("departmentSpecialty", str(place, "departmentSpecialty")),
    ...optional("facility", str(place, "facility")),
  });
}

/** The fields a list entry's digest covers: everything a person could see change. */
const LIST_FIELDS = [
  "externalId",
  "status",
  "statusString",
  "creationDate",
  "start",
  "end",
  "referredByProviderName",
  "referredToProviderName",
  "referredToFacility",
] as const;

/** The list fields that tell two fallback-keyed twins apart: see `identitiesOf`. */
const TIEBREAK_FIELDS = LIST_FIELDS.filter(
  (field) => field !== "status" && field !== "statusString",
);

/**
The list fields whose change asks for the details again. Not the names on the
list: a live read has returned a field blank for one call, and a blank name
must cost neither a details call nor a change (`portal-page-changes.ts`
`steadyReferral` keeps the last known one).
*/
const LIST_DIGEST_FIELDS = LIST_FIELDS.filter(
  (field) =>
    field !== "referredByProviderName" &&
    field !== "referredToProviderName" &&
    field !== "referredToFacility",
);

const DIGITS = /^\d{1,12}$/u;

interface ListedReferral {
  referral: PortalReferral;
  /** The per-session token the details call takes. Never stored. */
  token: string;
}

async function listed(entries: readonly Json[], visible: boolean): Promise<ListedReferral[]> {
  const fallback = await identitiesOf(
    "rd",
    entries.map((entry) => [
      str(entry, "creationDate"),
      str(entry, "referredByProviderName"),
      str(entry, "referredToProviderName"),
      str(entry, "referredToFacility"),
    ]),
    await Promise.all(
      // Not the status: twins would swap identities the moment one closed.
      entries.map((entry) => tiebreakOf(TIEBREAK_FIELDS.map((field) => str(entry, field)))),
    ),
  );
  const out: ListedReferral[] = [];
  for (const [index, entry] of entries.entries()) {
    const number = str(entry, "externalId");
    const statusCode = str(entry, "status");
    const referral: PortalReferral = {
      identity: DIGITS.test(number) ? `rfl:${number}` : (fallback.at(index) ?? ""),
      listDigest: await listDigestOf(LIST_DIGEST_FIELDS.map((field) => str(entry, field))),
      ...(DIGITS.test(number) && { referralNumber: number }),
      statusCode: DIGITS.test(statusCode) ? statusCode : "",
      ...optional("statusText", str(entry, "statusString")),
      ...optional("createdOn", calendarDate(str(entry, "creationDate")) ?? ""),
      ...optional("validFrom", calendarDate(str(entry, "start")) ?? ""),
      ...optional("validThrough", calendarDate(str(entry, "end")) ?? ""),
      authorizationVisible: visible,
      detailed: false,
    };
    const by = listParty(str(entry, "referredByProviderName"));
    const to = listParty(str(entry, "referredToProviderName"), str(entry, "referredToFacility"));
    if (by !== undefined) referral.referredBy = by;
    if (to !== undefined) referral.referredTo = to;
    out.push({ referral, token: str(entry, "internalId") });
  }
  return out;
}

/** Merge what the details add onto the list's own fields. */
function withDetails(referral: PortalReferral, details: unknown): PortalReferral {
  const report = own(details, "nativeReport");
  if (!isRecord(report)) {
    throw new AppError("portal_parse_failed", "the referral details carried no report", {
      endpoint: "ReferralDetails",
    });
  }
  const by = detailParty(own(report, "referredBy"));
  const to = detailParty(own(report, "referredTo"));
  const authorizations = own(report, "authorizations");
  const services = strings(report, "referralServices").map((text) => parseService(text));
  return {
    ...referral,
    ...((by ?? referral.referredBy) !== undefined && {
      referredBy: { ...referral.referredBy, ...by },
    }),
    ...((to ?? referral.referredTo) !== undefined && {
      referredTo: { ...referral.referredTo, ...to },
    }),
    ...optional("specialty", str(report, "type")),
    ...optional("networkStatus", str(report, "networkStatus")),
    services,
    authorizationCount: Array.isArray(authorizations) ? authorizations.length : 0,
    detailed: true,
  };
}

/**
Every referral, and the details of those that are new or changed (up to the
plan's pace). Throws whatever `post` throws for the list itself; a details call
that fails is a gap, and a session that ends during the details stops them.
*/
export async function loadReferrals(
  post: PagePost,
  plan: DetailPlan = OPEN_EVERYTHING,
): Promise<PageLoad<PortalReferral>> {
  const answer = await post(PATHS.referralList, "ListReferrals", {});
  const list = own(answer, "referralList");
  if (!Array.isArray(list)) {
    throw new AppError("portal_parse_failed", "the referrals answer carried no list", {
      endpoint: "ListReferrals",
    });
  }
  const entries = records(answer, "referralList");
  const gaps: PageGap[] = [];
  addGap(gaps, "list", "unparsed", list.length - entries.length);
  // The page's own script navigates elsewhere on this flag: whatever list came
  // with it is not one to trust as the whole (captured false on every portal).
  if (bool(answer, "shouldRedirect")) addGap(gaps, "list", "part_failed");
  const rows = await listed(entries, bool(answer, "canSeeAuthorizations"));

  let requests = 1;
  const counted: PagePost = (path, label, body) => {
    requests += 1;
    return post(path, label, body);
  };
  const pace = new DetailPace(plan.pace, gaps, "details", plan.expired);
  const states = await Promise.all(
    rows.map(({ referral, token }) =>
      token === ""
        ? Promise.resolve<DetailState>("known")
        : plan.state(referral.identity, referral.listDigest),
    ),
  );
  // In list order, but every one whose last try failed after all the rest.
  const items: PortalReferral[] = rows.map(({ referral }) => referral);
  for (const index of detailOrder(states)) {
    const row = rows.at(index);
    const state = states.at(index);
    if (row === undefined || state === undefined) continue;
    items[index] = await withPlannedDetails(row, state, counted, plan, pace);
  }
  return {
    items,
    complete: listComplete(gaps),
    gaps,
    requests,
    ...(pace.stopped !== null && { stopped: pace.stopped }),
  };
}

/** One listed referral, with its details when the plan and the pace say to read them. */
async function withPlannedDetails(
  { referral, token }: ListedReferral,
  state: DetailState,
  post: PagePost,
  plan: DetailPlan,
  pace: DetailPace,
): Promise<PortalReferral> {
  if (state === "known") return referral;
  const stuck = await plan.stuck(referral.identity, referral.listDigest);
  if (state === "failed_recently") {
    pace.failedRecently(stuck);
    return referral;
  }
  const outcome = await pace.read(
    async () =>
      withDetails(
        referral,
        await post(PATHS.referralDetails, "ReferralDetails", { RflId: token, GetFullRFL: true }),
      ),
    stuck,
  );
  if (outcome.read) return outcome.value;
  if (outcome.stopper !== undefined) return { ...referral, detailsStopper: outcome.stopper };
  return outcome.failure === null ? referral : { ...referral, detailsError: outcome.failure };
}
