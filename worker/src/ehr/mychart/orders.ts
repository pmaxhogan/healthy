/**
Upcoming orders: the tests and procedures the portal lists as still to do.

[confirmed from capture] One call, `GetHealthUpkeepData`, answers the whole
"health upkeep" page: preventive-care topics (not read here) and every upcoming
order, keyed by an order token, with its dates, its standing-order details and
its full instructions. The page's own "details" view adds only past
completions, so nothing else is called. There is no requisition to download.

Its `PageNonce` is one the page's script makes up (32 hex characters; the
answer echoes it back and it appears in no page), exactly like the Message
Center's, so the caller's nonce generator is used.

An order the portal lists from another organisation linked to this chart is
kept, marked `external` with that organisation's name: the same order can then
arrive through two portals, and only the first-party copy is ever marked
missing (`worker/src/db/repos/portal-orders.ts`).
*/

import { AppError } from "../../lib/errors.ts";

import { messageText } from "./message-text.ts";
import {
  bool,
  calendarDate,
  identitiesOf,
  isRecord,
  keyed,
  listComplete,
  addGap,
  own,
  optional,
  str,
  strings,
  tiebreakOf,
} from "./pages.ts";
import { PAGE_NONCE_KEY, PATHS } from "./wire.ts";

import type { PageGap, PageLoad, PagePost } from "./pages.ts";

/** How a standing (repeating) order repeats, as the portal words it. */
interface StandingInfo {
  interval?: string;
  occurrences?: string;
  originalOccurrences?: string;
  /** ISO date. */
  lastOccurrence?: string;
}

export interface PortalOrder {
  /** A content digest: see `pages.ts`. */
  identity: string;
  name: string;
  /** ISO dates. `latestDate` is the portal's "due by". */
  orderedOn?: string;
  earliestDate?: string;
  latestDate?: string;
  softLatestDate?: string;
  /** True when the portal says it can be done any time. */
  anytime: boolean;
  /** True when the dates are an approximate target. */
  approximate: boolean;
  standing: boolean;
  standingInfo?: StandingInfo;
  /** The order's instructions, as plain text. */
  instructions?: string;
  comments?: string[];
  /** `Lab`, `Procedure`, `Other`, ... as the portal groups it. */
  category?: string;
  /** The clinician who authorized it. */
  orderedBy?: string;
  /** ISO date it was last done, for a repeating order. */
  lastDone?: string;
  pastCompletions?: number;
  /** True when another organisation linked to this chart placed it. */
  external: boolean;
  /** That organisation's name, for an external order. */
  organization?: string;
}

interface Lookup {
  /** Provider name by `providerId`. */
  providers: Map<string, string>;
  /** Group by order key. */
  groupOf: Map<string, unknown>;
  /** `{isLocal, name}` by organisation token. */
  organizations: Map<string, { local: boolean; name: string }>;
}

function lookupOf(answer: unknown): Lookup {
  const providers = new Map<string, string>();
  for (const provider of keyed(answer, "providers").values()) {
    const id = str(provider, "providerId");
    const name = str(provider, "name");
    if (id !== "" && name !== "") providers.set(id, name);
  }
  const groups = keyed(answer, "upcomingOrderGroups");
  const groupOf = new Map<string, unknown>();
  for (const [orderKey, groupKey] of keyed(answer, "orderToGroupKeyMap")) {
    if (typeof groupKey === "string") groupOf.set(orderKey, groups.get(groupKey));
  }
  const organizations = new Map<string, { local: boolean; name: string }>();
  for (const [key, org] of keyed(answer, "organizations")) {
    organizations.set(str(org, "organizationId") || key, {
      local: bool(org, "isLocal"),
      name: str(org, "organizationName"),
    });
  }
  return { providers, groupOf, organizations };
}

function standingOf(order: unknown): StandingInfo | undefined {
  const info = own(order, "standingInfo");
  const out: StandingInfo = {
    ...optional("interval", str(info, "orderInterval")),
    ...optional("occurrences", str(info, "standingOccurrences")),
    ...optional("originalOccurrences", str(info, "originalStandingOccurrences")),
    ...optional("lastOccurrence", calendarDate(str(info, "lastOccurrenceDateISO")) ?? ""),
  };
  return Object.keys(out).length === 0 ? undefined : out;
}

function dateField(order: unknown, key: string): string {
  return calendarDate(str(order, key)) ?? "";
}

/** One order, or null when it has no name to show. */
function toOrder(
  orderKey: string,
  order: unknown,
  lookup: Lookup,
): Omit<PortalOrder, "identity"> | null {
  const name = str(order, "name");
  if (name === "") return null;
  const group = lookup.groupOf.get(orderKey);
  const org = lookup.organizations.get(str(group, "organizationId"));
  const external = org !== undefined && !org.local;
  const instructions = messageText(str(own(order, "instructionsMetadata"), "instructions"));
  const lastDone = own(order, "lastDoneInfo");
  const completions = own(lastDone, "pastCompletions");
  const comments = strings(own(order, "commentsMetadata"), "comments");
  const standingInfo = standingOf(order);
  return {
    name,
    ...optional("orderedOn", dateField(order, "orderedDateISO")),
    ...optional("earliestDate", dateField(order, "earliestDateISO")),
    ...optional("latestDate", dateField(order, "latestDateISO")),
    ...optional("softLatestDate", dateField(order, "softLatestDateISO")),
    anytime: bool(order, "isAnytime"),
    approximate: bool(order, "isApproxTarget"),
    standing: bool(own(order, "standingInfo"), "isStanding"),
    ...(standingInfo !== undefined && { standingInfo }),
    ...optional("instructions", instructions),
    ...(comments.length > 0 && { comments }),
    ...optional("category", str(group, "orderGroupType")),
    ...optional("orderedBy", lookup.providers.get(str(order, "authorizingProviderId")) ?? ""),
    ...optional("lastDone", dateField(lastDone, "lastDoneDateISO")),
    ...(Array.isArray(completions) &&
      completions.length > 0 && {
        pastCompletions: completions.length,
      }),
    external,
    ...(external && org.name !== "" && { organization: org.name }),
  };
}

/** Every upcoming order. One request. Throws whatever `post` throws. */
export async function loadUpcomingOrders(
  post: PagePost,
  nonce: () => string,
): Promise<PageLoad<PortalOrder>> {
  const answer = await post(PATHS.healthUpkeep, "HealthUpkeep", { [PAGE_NONCE_KEY]: nonce() });
  if (!isRecord(own(answer, "upcomingOrders"))) {
    throw new AppError("portal_parse_failed", "the health upkeep answer carried no orders", {
      endpoint: "HealthUpkeep",
    });
  }
  const lookup = lookupOf(answer);
  const gaps: PageGap[] = [];
  const parsed: Omit<PortalOrder, "identity">[] = [];
  for (const [orderKey, order] of keyed(answer, "upcomingOrders")) {
    const row = isRecord(order) ? toOrder(orderKey, order, lookup) : null;
    if (row === null) addGap(gaps, "list", "unparsed");
    else parsed.push(row);
  }
  const identities = await identitiesOf(
    "ord",
    // Keyed on the order's own row: its name and date. Not the clinician, the
    // organisation (and so `external`) or the category: each is looked up in
    // a map the same answer carries, and a lookup that comes back blank once
    // must not re-key the order.
    parsed.map((order) => [order.name, order.orderedOn ?? ""]),
    // The object's key order is its per-session tokens': twins are numbered by
    // their own content instead, the looked-up fields left out for the same reason.
    await Promise.all(
      parsed.map((order) => {
        const content: Record<string, unknown> = { ...order };
        for (const field of ["orderedBy", "organization", "external", "category"]) {
          Reflect.deleteProperty(content, field);
        }
        return tiebreakOf([JSON.stringify(content)]);
      }),
    ),
  );
  const items = parsed.map((order, index) => ({ identity: identities.at(index) ?? "", ...order }));
  return { items, complete: listComplete(gaps), gaps, requests: 1 };
}
