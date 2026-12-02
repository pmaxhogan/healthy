/**
Documents: letters, My Documents, and the scans attached to test results.

Three lists, one load, because they are one thing to a reader -- "what paper
has the health system put in my chart" -- and one tool serves them. Each part
is read on its own: one that fails is a gap (`part_failed`), not a failed load,
unless the session itself is gone.

### What is never called here

Only list calls. A letter's body (`GetLetterDetails`) and a document's file
(`GetDocumentDetails`, then the download) are what opening one in the portal
does, and opening is what clears its unread flag; neither is called on the sync
path. What a later fetch needs is kept as a `handle`.

### Result scans

[confirmed from capture] A scanned result (an imaging report, say) is
listed nowhere but in that result's details: the results list shows
`scans: []` for every result, and `GetDetails` names `scans[{dcsId,
fileExtension}]`. So every result has to be opened once to learn whether it has
one. Whether opening an unread result marks it read was not observed (both
captured openings were of results already read), so a result the portal marks
unread, or with an unread comment, is never opened: it is a gap
(`unread_not_opened`) until the owner has read it. Another organisation's
result is opened the same way, by that organisation's token -- a capture shows
the portal's own page doing exactly that, and getting a scan back. The rest are
opened at the plan's pace, and the ones already opened with an unchanged list
entry are not opened again.

### My Documents paging

[confirmed from capture] The first call (`isInitialLoad: true`) answers the
newest 25 documents; "Load more documents" sends the same call with
`isInitialLoad: false` and nothing else, and the portal answers the next 25 --
the position is kept in the session, so the calls go in order on one session.
There is no "more" flag: a page shorter than 25 is the last one (a total that is
an exact multiple of 25 costs one more call, which answers none). A page that
repeats only documents already read is a paging failure (`part_failed`), never a
loop and never "the end".
*/

import { AppError, isAppError } from "../../lib/errors.ts";

import {
  DetailPace,
  NO_TWINS,
  OPEN_EVERYTHING,
  addGap,
  detailOrder,
  isRecheck,
  bool,
  calendarDate,
  identitiesOf,
  instant,
  keyed,
  listComplete,
  listDigestOf,
  optional,
  own,
  records,
  str,
} from "./pages.ts";
import { PAGE_NONCE_KEY, PATHS } from "./wire.ts";

import type {
  DetailPlan,
  DetailState,
  Json,
  PageGap,
  PageLoad,
  PagePost,
  TwinBook,
} from "./pages.ts";

export type PortalDocumentKind = "letter" | "document" | "result_scan";

export const PORTAL_DOCUMENT_KINDS: readonly PortalDocumentKind[] = [
  "letter",
  "document",
  "result_scan",
];

/**
What fetching one document later takes, as this session's list named it. The
portal's own tokens: whether they survive a new sign-in is not known, so a
fetch should prefer the handle of the latest read.
*/
export interface PortalDocumentHandle {
  dcsId?: string;
  docId?: string;
  fileExtension?: string;
  /** "" for the portal's own organisation. */
  organizationId?: string;
  /** A letter's `hnoId` and the visit token its details call takes. */
  letterId?: string;
  csn?: string;
}

/**
Why the MCP's `get_portal_document_content` will not fetch a stored document,
or null when it will: the one predicate behind that tool and
`get_portal_documents`' `fetchable`.

 - `unread_not_opened`: the portal does not say it has been read. Opening a
   document is what clears its unread flag in the portal, whether fetching it
   does has not been observed, and nothing here ever changes a read flag: the
   owner opens it in the portal first. A missing flag is not proof it was read.
   (A result scan is only ever stored for a result already read.)
 - `not_fetchable`: the portal offers it only as a preview, waits for a
   signature on it, or the list named no handle to fetch it by.
*/
export function documentFetchRefusal(
  document: Pick<PortalDocument, "kind" | "unread" | "previewOnly" | "signaturePending">,
  handle: PortalDocumentHandle | null | undefined,
): "unread_not_opened" | "not_fetchable" | null {
  if (document.unread !== false) return "unread_not_opened";
  if (
    handle === null ||
    handle === undefined ||
    document.previewOnly === true ||
    document.signaturePending === true
  ) {
    return "not_fetchable";
  }
  const id = document.kind === "letter" ? handle.letterId : handle.dcsId;
  return id === undefined || id === "" ? "not_fetchable" : null;
}

/** The test result a scan belongs to. */
interface ScannedResult {
  name: string;
  /** ISO instant the portal sorts the result by. */
  date?: string;
  /** `LAB`, `IMAGING`, `PROCEDURE`, ... */
  type?: string;
}

export interface PortalDocument {
  /** A content digest: see `pages.ts`. */
  identity: string;
  kind: PortalDocumentKind;
  /** A letter's reason, a document's description, a scan's result name. */
  title?: string;
  /** My Documents' own type label (`Referral`, an authorization, ...). */
  docType?: string;
  /** ISO date (letters, documents) or instant (result scans). */
  date?: string;
  /** The portal's own unread flag; absent where it has none. */
  unread?: boolean;
  fileExtension?: string;
  /** A letter's author, when the portal names one. */
  author?: string;
  /** A letter's department. */
  department?: string;
  result?: ScannedResult;
  /** My Documents' own flags, kept as the portal sent them. */
  downloadOnly?: boolean;
  previewOnly?: boolean;
  signaturePending?: boolean;
  /** For a result scan: true when the result is another organisation's. */
  external: boolean;
  handle?: PortalDocumentHandle;
  /**
  The row's own id in the portal (a letter's id, a My Documents row's
  `dcsID|docID`): what pairs it with its stored twin. Read by storage, never
  stored in the payload.
  */
  rowId?: string;
}

/** One listed test result, and what this load did about it. */
interface ResultSighting {
  identity: string;
  listDigest: string;
  /** The result's own key in the portal: what pairs it with its stored twin. */
  rowId: string;
  /** True when this load opened it, so its scans in `items` are all it has. */
  detailed: boolean;
  scans: number;
  /** This load's details call failed, with this code: storage holds the next try back a day. */
  failure?: string;
  /** This load's details call is the one that stopped them: a strike (see `portal-pages.ts`). */
  stopper?: string;
}

export interface PortalDocumentsLoad extends PageLoad<PortalDocument> {
  /** Per kind: whether that part's list was read whole. A part that was not marks nothing missing. */
  partComplete: Record<PortalDocumentKind, boolean>;
  results: ResultSighting[];
}

/** How many documents a My Documents page holds; a shorter page is the last. */
const MY_DOCUMENTS_PAGE = 25;

// --- letters ---------------------------------------------------------------------

async function loadLetters(
  post: PagePost,
  gaps: PageGap[],
  twins: TwinBook,
): Promise<PortalDocument[]> {
  const answer = await post(PATHS.lettersList, "LettersList", {});
  const list = own(answer, "letters");
  if (!Array.isArray(list)) {
    throw new AppError("portal_parse_failed", "the letters answer carried no list", {
      endpoint: "LettersList",
    });
  }
  const entries = records(answer, "letters");
  addGap(gaps, "letters", "unparsed", list.length - entries.length);
  const users = keyed(answer, "users");
  const departments = keyed(answer, "departments");
  const rows = entries.map((letter) => ({
    letter,
    author: str(users.get(str(letter, "empId")), "name"),
    department: str(departments.get(str(letter, "depId")), "name"),
  }));
  // Keyed on the letter's own row only: its date, reason and the raw
  // department and author ids it carries. Their NAMES come from maps the same
  // answer carries, and a lookup that comes back blank once must not re-key
  // it. Twins keep the numbers storage remembers (`identitiesOf`).
  const identities = await identitiesOf(
    "let",
    rows.map(({ letter }) => [
      str(letter, "dateISO"),
      str(letter, "reason"),
      str(letter, "depId"),
      str(letter, "empId"),
    ]),
    rows.map(({ letter }) => letterRowId(letter)),
    twins,
  );
  return rows.map(({ letter, author, department }, index) => {
    const viewed = own(letter, "viewed");
    return {
      identity: identities.at(index) ?? "",
      kind: "letter",
      ...optional("title", str(letter, "reason")),
      ...optional("date", calendarDate(str(letter, "dateISO")) ?? ""),
      ...(typeof viewed === "boolean" && { unread: !viewed }),
      ...optional("author", author),
      ...optional("department", department),
      external: false,
      ...optional("rowId", letterRowId(letter)),
      handle: {
        ...optional("letterId", str(letter, "hnoId")),
        ...optional("csn", str(letter, "csn")),
      },
    };
  });
}

// --- My Documents ----------------------------------------------------------------

function myDocument(entry: Json, identity: string): PortalDocument {
  const isNew = own(entry, "new");
  const extension = str(entry, "docExt");
  return {
    identity,
    kind: "document",
    ...optional("title", str(entry, "docDesc")),
    ...optional("docType", str(entry, "docType")),
    ...optional("date", calendarDate(str(entry, "date")) ?? ""),
    ...(typeof isNew === "boolean" && { unread: isNew }),
    ...optional("fileExtension", extension),
    ...(bool(entry, "downloadOnly") && { downloadOnly: true }),
    ...(bool(entry, "onlyAllowedPreview") && { previewOnly: true }),
    ...(bool(entry, "pendingRequiredSignatures") && { signaturePending: true }),
    external: false,
    ...optional("rowId", documentRowId(entry)),
    handle: {
      ...optional("dcsId", str(entry, "dcsID")),
      ...optional("docId", str(entry, "docID")),
      ...optional("fileExtension", extension),
      organizationId: "",
    },
  };
}

/** One My Documents page: its rows, and how many the portal sent in all. */
async function documentsPage(
  post: PagePost,
  first: boolean,
): Promise<{ entries: Json[]; sent: number }> {
  const answer = await post(PATHS.otherDocuments, "OtherDocuments", { isInitialLoad: first });
  const list = own(answer, "documents");
  if (!Array.isArray(list)) {
    throw new AppError("portal_parse_failed", "the documents answer carried no list", {
      endpoint: "OtherDocuments",
    });
  }
  return { entries: records(answer, "documents"), sent: list.length };
}

/** A letter's own id in the portal: what pairs it with its stored twin. */
function letterRowId(letter: unknown): string {
  return str(letter, "hnoId");
}

/** A My Documents row's own id in the portal, or "" when it names none. */
function documentRowId(entry: unknown): string {
  const dcs = str(entry, "dcsID");
  const doc = str(entry, "docID");
  return dcs === "" && doc === "" ? "" : `${dcs}|${doc}`;
}

/**
The portal's own per-session ids of one document, for telling pages apart, or
null for a row that names neither (it cannot be checked, and is not counted as
a repeat).
*/
function sessionIdOf(entry: Json): string | null {
  const dcs = str(entry, "dcsID");
  const doc = str(entry, "docID");
  return dcs === "" && doc === "" ? null : `${dcs}\u{0}${doc}`;
}

/**
Every My Documents page, to the end.

The position is the session's, not this read's, so a second read on the same
session -- the next hourly pass, or an MCP-started sync running alongside this
one -- can move it underneath. What that can look like from here is a page
that repeats a row an earlier page of this read already gave, or a row twice
in one page: either makes the whole part `part_failed` (nothing in it may be
flagged missing), never a deduplicated "end". A page skipped outright leaves
no trace here; the stored count guards that (`planDocuments`).
*/
async function allDocuments(post: PagePost, gaps: PageGap[]): Promise<Json[]> {
  const entries: Json[] = [];
  const seen = new Set<string>();
  let first = true;
  for (;;) {
    const page = await documentsPage(post, first);
    first = false;
    addGap(gaps, "my_documents", "unparsed", page.sent - page.entries.length);
    let repeated = false;
    for (const entry of page.entries) {
      const id = sessionIdOf(entry);
      if (id === null) continue;
      if (seen.has(id)) repeated = true;
      seen.add(id);
    }
    if (repeated) {
      // The session's position moved under this read, or the portal is not
      // paging: either way this read cannot say what the list holds.
      addGap(gaps, "my_documents", "part_failed");
      return entries;
    }
    entries.push(...page.entries);
    if (page.sent < MY_DOCUMENTS_PAGE) return entries;
  }
}

async function loadMyDocuments(
  post: PagePost,
  gaps: PageGap[],
  twins: TwinBook,
): Promise<PortalDocument[]> {
  const entries = await allDocuments(post, gaps);
  // Keyed on what the document is, never on how the portal offers it: a live
  // read has returned a row's extension blank (and its download-only flag
  // flipped) for one call, so `docExt` and the offer flags are in neither the
  // key nor the twins' numbering (`worker/src/db/portal-page-changes.ts`
  // `steadyDocument` keeps the last known values instead). Twins keep the
  // numbers storage remembers (`identitiesOf`).
  const identities = await identitiesOf(
    "doc",
    entries.map((entry) => [str(entry, "docType"), str(entry, "docDesc"), str(entry, "dateRaw")]),
    entries.map((entry) => documentRowId(entry)),
    twins,
  );
  return entries.map((entry, index) => myDocument(entry, identities.at(index) ?? ""));
}

// --- test results and their scans ---------------------------------------------------

interface ListedResult {
  /** This session's token: what the details call takes. Never stored. */
  token: string;
  name: string;
  date?: string;
  type?: string;
  read: boolean;
  external: boolean;
  /** The organisation's token, for the details call of a non-local result. */
  organizationId: string;
  listDigest: string;
}

/** The answer to `GetList`'s first call, before any "load more". */
const FIRST_RESULTS_PAGE = {
  groupType: "UNINITIALIZED",
  searchString: "",
  maxResults: 0,
  isCurAdmFilterEnabled: false,
  startDate: "",
  endDate: "",
} as const;

/** What the page's own "load more" asks for at a time. */
const MORE_RESULTS = 100;

function unreadComment(result: unknown): boolean {
  return records(result, "providerComments").some((comment) =>
    bool(own(comment, "content"), "isUnread"),
  );
}

async function listedResult(
  result: unknown,
  organization: { local: boolean } | undefined,
  groupOrg: string,
): Promise<ListedResult | null> {
  const token = str(result, "key");
  const name = str(result, "name");
  if (token === "" || name === "") return null;
  const meta = own(result, "orderMetadata");
  const readFlag = str(meta, "read");
  const date = instant(str(meta, "prioritizedInstantISO"));
  const type = str(meta, "resultType");
  // Anything but the portal's own "Read" is treated as unread: opening could clear it.
  const read = readFlag === "Read" && !unreadComment(result);
  return {
    token,
    name,
    ...(date !== undefined && { date }),
    ...optional("type", type),
    read,
    external: organization !== undefined && !organization.local,
    organizationId: groupOrg,
    listDigest: await listDigestOf([
      name,
      date ?? "",
      type,
      readFlag,
      String(bool(result, "hasComment")),
      String(bool(result, "isAbnormal")),
      String(unreadComment(result)),
    ]),
  };
}

/** The result tokens one group lists. */
function groupTokens(group: unknown): string[] {
  const list = own(group, "resultList");
  return Array.isArray(list)
    ? (list as unknown[]).filter((token): token is string => typeof token === "string")
    : [];
}

/** One page's results, in the order its groups list them. */
async function pageResults(
  page: unknown,
  organizations: ReadonlyMap<string, { local: boolean }>,
  gaps: PageGap[],
): Promise<ListedResult[]> {
  const byToken = new Map<string, unknown>();
  for (const result of keyed(page, "newResults").values()) byToken.set(str(result, "key"), result);
  const out: ListedResult[] = [];
  for (const group of records(page, "newResultGroups")) {
    const orgId = str(group, "organizationID");
    for (const token of groupTokens(group)) {
      const result = byToken.get(token);
      const row =
        result === undefined ? null : await listedResult(result, organizations.get(orgId), orgId);
      if (row === null) addGap(gaps, "results", "unparsed");
      else out.push(row);
    }
  }
  return out;
}

async function resultOrganizations(post: PagePost): Promise<Map<string, { local: boolean }>> {
  const answer = await post(PATHS.resultsCommunity, "ResultsCommunity", {});
  const out = new Map<string, { local: boolean }>();
  for (const [key, org] of keyed(answer, "organizations")) {
    out.set(str(org, "organizationId") || key, { local: bool(org, "isLocal") });
  }
  return out;
}

/** The next "load more" body, or null when the list says it is whole. */
function nextResultsPage(page: unknown, gaps: PageGap[]): Json | null {
  if (bool(page, "areResultsFullyLoaded")) return null;
  const lastGroupKeys = new Map<string, string>();
  for (const [orgKey, info] of keyed(page, "organizationLoadMoreInfo")) {
    const last = str(info, "lastGroupKey");
    if (last !== "") lastGroupKeys.set(orgKey, last);
  }
  if (lastGroupKeys.size === 0) {
    // Not whole, and nothing says where to go on from.
    addGap(gaps, "results", "paging_unverified");
    return null;
  }
  return {
    ...FIRST_RESULTS_PAGE,
    groupType: str(page, "groupBy") || "ORDER",
    lastGroupKeys: Object.fromEntries(lastGroupKeys),
    maxResults: MORE_RESULTS,
  };
}

/** Every listed result, every page, to the end. */
async function listResults(post: PagePost, gaps: PageGap[]): Promise<ListedResult[]> {
  const organizations = await resultOrganizations(post);
  const results: ListedResult[] = [];
  const seen = new Set<string>();
  let body: Json | null = { ...FIRST_RESULTS_PAGE };
  while (body !== null) {
    const page = await post(PATHS.resultsList, "ResultsList", body);
    const rows = await pageResults(page, organizations, gaps);
    const fresh = rows.filter((row) => !seen.has(row.token));
    for (const row of fresh) seen.add(row.token);
    results.push(...fresh);
    body = nextResultsPage(page, gaps);
    if (body === null || fresh.length > 0) continue;
    // Claims more, adds nothing: stop rather than loop.
    addGap(gaps, "results", "part_failed");
    body = null;
  }
  return results;
}

function scanDocuments(result: ListedResult, identity: string, details: unknown): PortalDocument[] {
  if (!Array.isArray(own(details, "results"))) {
    // Not "opened, no scans": that would be remembered as checked.
    throw new AppError("portal_parse_failed", "the result details carried no results", {
      endpoint: "ResultDetails",
    });
  }
  const scans = records(details, "results").flatMap((entry) => records(entry, "scans"));
  return scans
    .map((scan, index): PortalDocument | null => {
      const dcsId = str(scan, "dcsId");
      if (dcsId === "") return null;
      const extension = str(scan, "fileExtension");
      return {
        identity: `${identity}/scan${String(index + 1)}`,
        kind: "result_scan",
        title: result.name,
        ...optional("date", result.date ?? ""),
        unread: false,
        ...optional("fileExtension", extension),
        result: {
          name: result.name,
          ...optional("date", result.date ?? ""),
          ...optional("type", result.type ?? ""),
        },
        external: result.external,
        handle: {
          dcsId,
          ...optional("fileExtension", extension),
          organizationId: result.external ? result.organizationId : "",
        },
      };
    })
    .filter((document): document is PortalDocument => document !== null);
}

interface ScanPass {
  items: PortalDocument[];
  sightings: ResultSighting[];
  /** The code that stopped the details calls, if one did. */
  stopped: string | null;
}

/** What opening one result needs. */
interface ResultOpener {
  post: PagePost;
  nonce: () => string;
  plan: DetailPlan;
  pace: DetailPace;
  pass: ScanPass;
}

/** Open one listed result's details when its state says to, recording the outcome on its sighting. */
async function openResult(
  { post, nonce, plan, pace, pass }: ResultOpener,
  result: ListedResult,
  sighting: ResultSighting,
  state: DetailState | "unread",
): Promise<void> {
  if (state === "known" || state === "unread") return;
  const stuck = await plan.stuck(sighting.identity, result.listDigest);
  if (state === "failed_recently") {
    pace.failedRecently(stuck);
    return;
  }
  const outcome = await pace.read(
    async () =>
      scanDocuments(
        result,
        sighting.identity,
        await post(PATHS.resultDetails, "ResultDetails", {
          // "" for the portal's own organisation, as its page sends; another
          // organisation's result is asked for by that organisation's token.
          organizationID: result.external ? result.organizationId : "",
          orderKey: result.token,
          [PAGE_NONCE_KEY]: nonce(),
        }),
      ),
    stuck,
    isRecheck(state),
  );
  if (!outcome.read) {
    if (outcome.failure !== null) sighting.failure = outcome.failure;
    if (outcome.stopper !== undefined) sighting.stopper = outcome.stopper;
    return;
  }
  pass.items.push(...outcome.value);
  sighting.detailed = true;
  sighting.scans = outcome.value.length;
}

/** What to do about one listed result this pass, before the pace is asked. */
async function stateOf(
  result: ListedResult,
  identity: string,
  plan: DetailPlan,
): Promise<DetailState | "unread"> {
  return result.read ? plan.state(identity, result.listDigest, result.date) : "unread";
}

async function loadResultScans(
  post: PagePost,
  nonce: () => string,
  plan: DetailPlan,
  gaps: PageGap[],
  twins: TwinBook,
): Promise<ScanPass> {
  const listed = await listResults(post, gaps);
  // Keyed on the result's name and type, never its prioritized instant (which
  // can move when a result is finalised, or come back blank once): same-named
  // results keep the numbers storage remembers (`identitiesOf`), paired by the
  // result's own key.
  const identities = await identitiesOf(
    "res",
    listed.map((result) => [result.name, result.type ?? ""]),
    listed.map((result) => result.token),
    twins,
  );
  const pass: ScanPass = { items: [], sightings: [], stopped: null };
  const pace = new DetailPace(plan.pace, gaps, "result_details", plan.expired);
  const states = await Promise.all(
    listed.map((result, index) => stateOf(result, identities.at(index) ?? "", plan)),
  );
  for (const [index, result] of listed.entries()) {
    pass.sightings.push({
      identity: identities.at(index) ?? "",
      listDigest: result.listDigest,
      rowId: result.token,
      detailed: false,
      scans: 0,
    });
    if (states.at(index) === "unread") addGap(gaps, "result_details", "unread_not_opened");
  }
  // New results first, then changed ones, then failed ones, then the re-checks
  // oldest check first (`detailOrder`).
  const opener: ResultOpener = { post, nonce, plan, pace, pass };
  const known = states.map((state) => (state === "unread" ? "known" : state));
  const checkedAt = await Promise.all(
    known.map((state, index) =>
      isRecheck(state) && plan.checkedAt !== undefined
        ? plan.checkedAt(identities.at(index) ?? "")
        : Promise.resolve(null),
    ),
  );
  const order = detailOrder(known, checkedAt);
  for (const index of order) {
    const result = listed.at(index);
    const sighting = pass.sightings.at(index);
    const state = states.at(index);
    if (result === undefined || sighting === undefined || state === undefined) continue;
    await openResult(opener, result, sighting, state);
  }
  pass.stopped = pace.stopped;
  return pass;
}

// --- the load ----------------------------------------------------------------------

/**
True when the portal answered a list call with a web page or a non-200 status
where its JSON belongs (`client.ts` marks those): the page may simply not be
offered on this portal, which is told apart from a JSON answer of an unknown
shape.
*/
export function isPageUnavailable(error: unknown): boolean {
  return (
    isAppError(error) &&
    error.code === "portal_parse_failed" &&
    error.details?.answeredWithPage === true
  );
}

/**
Run one part; a parse failure is that part's gap (`part_unavailable` when the
portal answered with a page), a dead session or a refusal ends the load.
*/
async function part<T>(name: string, gaps: PageGap[], read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    if (!isAppError(error) || error.code !== "portal_parse_failed") throw error;
    addGap(gaps, name, isPageUnavailable(error) ? "part_unavailable" : "part_failed");
    return null;
  }
}

function partGaps(gaps: readonly PageGap[], parts: readonly string[]): PageGap[] {
  return gaps.filter((gap) => parts.includes(gap.part));
}

/**
Letters, My Documents and result scans. Throws only when the session is gone
or the portal cannot be reached; a part the portal answers badly is a gap.
*/
export async function loadPortalDocuments(
  portalPost: PagePost,
  nonce: () => string,
  plan: DetailPlan = OPEN_EVERYTHING,
  twins: TwinBook = NO_TWINS,
): Promise<PortalDocumentsLoad> {
  let requests = 0;
  const post: PagePost = (path, label, body) => {
    requests += 1;
    return portalPost(path, label, body);
  };
  const gaps: PageGap[] = [];
  const letters = await part("letters", gaps, () => loadLetters(post, gaps, twins));
  const documents = await part("my_documents", gaps, () => loadMyDocuments(post, gaps, twins));
  const scans = await part("results", gaps, () => loadResultScans(post, nonce, plan, gaps, twins));
  if (letters === null && documents === null && scans === null && unavailableEverywhere(gaps)) {
    // Not one part of the page is offered: the page's failure, not three gaps.
    throw new AppError("portal_parse_failed", "no part of the documents page answered with JSON", {
      endpoint: "Documents",
      answeredWithPage: true,
    });
  }
  const partComplete: Record<PortalDocumentKind, boolean> = {
    letter: letters !== null && listComplete(partGaps(gaps, ["letters"])),
    document: documents !== null && listComplete(partGaps(gaps, ["my_documents"])),
    result_scan: scans !== null && listComplete(partGaps(gaps, ["results"])),
  };
  return {
    items: [...(letters ?? []), ...(documents ?? []), ...(scans?.items ?? [])],
    complete: Object.values(partComplete).every(Boolean),
    gaps,
    requests,
    partComplete,
    results: scans?.sightings ?? [],
    ...(typeof scans?.stopped === "string" && { stopped: scans.stopped }),
  };
}

/** True when each of the three parts answered with a page. */
function unavailableEverywhere(gaps: readonly PageGap[]): boolean {
  return ["letters", "my_documents", "results"].every((name) =>
    gaps.some((gap) => gap.part === name && gap.reason === "part_unavailable"),
  );
}
