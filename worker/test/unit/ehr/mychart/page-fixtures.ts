// Synthetic MyChart list-page answers (referrals, health upkeep, letters, My
// Documents, test results) and a fake `post` that serves them by path.
//
// The shapes follow what a capture of the real API showed; every name, id,
// date and text below is invented. Nothing here came from a real record. The
// fake records every call (path and body) so a test can assert request counts
// and the exact bodies sent, and can be told to fail a path.

import { PATHS } from "../../../../src/ehr/mychart/wire.ts";
import { AppError } from "../../../../src/lib/errors.ts";

import type { PagePost } from "../../../../src/ehr/mychart/pages.ts";

export const NONCE = "0123456789abcdef0123456789abcdef";

export const LOCAL_ORG = "WP-24org-local-24x";
export const EXTERNAL_ORG = "WP-24org-ext-24x";

export interface RecordedCall {
  path: string;
  body: Record<string, unknown>;
}

export interface PagesState {
  /** The raw answer each path gives. A path with no entry answers an empty object. */
  answers: Map<string, unknown>;
  /** Referral details by the `RflId` the call sends. */
  referralDetails: Map<string, unknown>;
  /** Result list pages, served in call order. The last one repeats. */
  resultPages: unknown[];
  /** My Documents pages, answered in call order; empty means `answers` serves them. */
  documentPages: unknown[];
  /** Result details by the `orderKey` the call sends. */
  resultDetails: Map<string, unknown>;
  /** A path that fails, optionally only from its Nth call (1-based) on. */
  failures: Map<string, { error: AppError; fromCall: number }>;
  calls: RecordedCall[];
}

export function newState(): PagesState {
  return {
    answers: new Map(),
    referralDetails: new Map(),
    resultPages: [],
    documentPages: [],
    resultDetails: new Map(),
    failures: new Map(),
    calls: [],
  };
}

export function parseFailure(): AppError {
  return new AppError("portal_parse_failed", "synthetic parse failure");
}

export function sessionExpired(): AppError {
  return new AppError("portal_session_expired", "synthetic session expiry");
}

export function failPath(state: PagesState, path: string, error: AppError, fromCall = 1): void {
  state.failures.set(path, { error, fromCall });
}

/** How many recorded calls went to a path. */
export function callsTo(state: PagesState, path: string): RecordedCall[] {
  return state.calls.filter((call) => call.path === path);
}

/** A `post` that answers from the state, the way the client's `post` would. */
export function fakePost(state: PagesState): PagePost {
  return (path, _label, body) => {
    state.calls.push({ path, body: body as Record<string, unknown> });
    const failure = state.failures.get(path);
    if (failure !== undefined && callsTo(state, path).length >= failure.fromCall) {
      return Promise.reject(failure.error);
    }
    const sent = body as Record<string, unknown>;
    if (path === PATHS.referralDetails) {
      return Promise.resolve(state.referralDetails.get(String(sent.RflId)) ?? {});
    }
    if (path === PATHS.resultDetails) {
      return Promise.resolve(state.resultDetails.get(String(sent.orderKey)) ?? {});
    }
    if (path === PATHS.otherDocuments && state.documentPages.length > 0) {
      const index = Math.min(callsTo(state, path).length - 1, state.documentPages.length - 1);
      return Promise.resolve(state.documentPages.at(index) ?? {});
    }
    if (path === PATHS.resultsList) {
      const index = Math.min(callsTo(state, path).length - 1, state.resultPages.length - 1);
      return Promise.resolve(state.resultPages.at(index) ?? {});
    }
    return Promise.resolve(state.answers.get(path) ?? {});
  };
}

// --- referrals ---------------------------------------------------------------------

export interface ReferralSeed {
  n: number;
  status?: string;
  statusString?: string;
  creationDate?: string;
  referredTo?: string;
  referredBy?: string;
  facility?: string;
  start?: string;
  end?: string;
}

export function referralToken(n: number): string {
  return `WP-24ref-${String(n).padStart(3, "0")}-24x`;
}

export function referralNumber(n: number): string {
  return String(100_000_000 + n);
}

function referralEntry(seed: ReferralSeed): Record<string, unknown> {
  return {
    internalId: referralToken(seed.n),
    externalId: referralNumber(seed.n),
    status: seed.status ?? "2",
    statusString: seed.statusString ?? "Open",
    creationDate: seed.creationDate ?? "1/5/2026",
    dte: 20_000 + seed.n,
    referredToProviderName: seed.referredTo ?? "Dr. Example Specialist",
    referredByProviderName: seed.referredBy ?? "Dr. Example Primary",
    referredToFacility: seed.facility ?? "Example Specialty Clinic",
    start: seed.start ?? "1/5/2026",
    end: seed.end ?? "7/5/2026",
  };
}

export function referralListAnswer(
  seeds: ReferralSeed[],
  options: { canSeeAuthorizations?: boolean } = {},
): Record<string, unknown> {
  return {
    referralList: seeds.map((seed) => referralEntry(seed)),
    canSendMessage: true,
    canSeeAuthorizations: options.canSeeAuthorizations ?? false,
    shouldRedirect: false,
  };
}

function side(name: string, department: string): Record<string, unknown> {
  return {
    placeOfService: {
      department,
      departmentSpecialty: `${department} Specialty`,
      facility: "Example Specialty Clinic",
      address: ["1 Example Way", "Exampleville"],
      phoneNumber: "555-0100",
    },
    provider: { id: `WP-24prov-${name}-24x`, name, primarySpecialty: "Example Medicine" },
  };
}

export function referralDetailsAnswer(
  seed: ReferralSeed,
  options: { services?: string[]; type?: string; authorizations?: unknown[] } = {},
): Record<string, unknown> {
  return {
    internalId: referralToken(seed.n),
    externalId: referralNumber(seed.n),
    rflRptId: "",
    reportMnemonic: "",
    canSendMessage: true,
    nativeReport: {
      referredTo: side("Dr. Example Specialist", "Example Referral Dept"),
      referredBy: side("Dr. Example Primary", "Example Primary Dept"),
      authorizations: options.authorizations ?? [],
      referralServices: options.services ?? [
        "12345 - SOME SERVICE DESCRIPTION",
        "FREE TEXT SERVICE WITHOUT CODE",
      ],
      type: options.type ?? "Example Specialty Consult",
      networkStatus: "",
    },
    referralListEntry: referralEntry(seed),
  };
}

/** A state holding these referrals, with details for each. */
export function referralsState(seeds: ReferralSeed[]): PagesState {
  const state = newState();
  state.answers.set(PATHS.referralList, referralListAnswer(seeds));
  for (const seed of seeds) {
    state.referralDetails.set(referralToken(seed.n), referralDetailsAnswer(seed));
  }
  return state;
}

// --- health upkeep (upcoming orders) --------------------------------------------------

export interface OrderSeed {
  key: string;
  name: string;
  ordered?: string;
  group?: "Lab" | "Procedure" | "Other";
  org?: string;
  instructions?: string;
  standing?: boolean;
  latest?: string;
}

const ORDERING_CLINICIAN_ID = "WP-24clin-orders-24x";

export function upkeepAnswer(seeds: OrderSeed[]): Record<string, unknown> {
  const upcomingOrders: Record<string, unknown> = {};
  const orderToGroupKeyMap: Record<string, string> = {};
  const upcomingOrderGroups: Record<string, unknown> = {};
  for (const seed of seeds) {
    upcomingOrders[seed.key] = {
      orderId: `WP-24ord-${seed.key}-24x`,
      name: seed.name,
      orderedDateISO: seed.ordered ?? "2026-01-10",
      isAnytime: false,
      isApproxTarget: false,
      softLatestDateISO: "",
      earliestDateISO: "2026-01-11",
      latestDateISO: seed.latest ?? "2026-03-01",
      standingInfo: {
        isStanding: seed.standing ?? false,
        orderInterval: "",
        standingOccurrences: "",
        originalStandingOccurrences: "",
        lastOccurrenceDateISO: "",
      },
      lastDoneInfo: { pastCompletions: [], lastDoneDateISO: "" },
      commentsMetadata: { comments: [], commentsKey: "" },
      instructionsMetadata: {
        instructions: seed.instructions ?? "<p>Bring <b>no</b> food.</p>",
        instructionsKey: `WP-24ins-${seed.key}-24x`,
      },
      orderType: 1,
      authorizingProviderId: ORDERING_CLINICIAN_ID,
    };
    orderToGroupKeyMap[seed.key] = `grp-${seed.key}`;
    upcomingOrderGroups[`grp-${seed.key}`] = {
      organizationId: seed.org ?? LOCAL_ORG,
      orderGroupType: seed.group ?? "Lab",
    };
  }
  return {
    healthUpkeepRefs: [],
    upcomingOrders,
    orderToGroupKeyMap,
    upcomingOrderGroups,
    providers: {
      p1: {
        providerId: ORDERING_CLINICIAN_ID,
        empId: "WP-24emp-1-24x",
        name: "Dr. Example Orderer",
        photoUrl: "",
        organizationId: LOCAL_ORG,
        remoteEncrypted: false,
      },
    },
    organizations: organizations(),
    pageInfo: { pageNonce: NONCE },
  };
}

function organizations(): Record<string, unknown> {
  return {
    [LOCAL_ORG]: {
      organizationId: LOCAL_ORG,
      organizationName: "Example Home Health",
      isLocal: true,
    },
    [EXTERNAL_ORG]: {
      organizationId: EXTERNAL_ORG,
      organizationName: "Example Community Hospital",
      isLocal: false,
    },
  };
}

// --- letters, My Documents -------------------------------------------------------------

export interface LetterSeed {
  n: number;
  viewed?: boolean;
  reason?: string;
  withAuthor?: boolean;
}

function lettersAnswer(seeds: LetterSeed[]): Record<string, unknown> {
  return {
    letters: seeds.map((seed) => ({
      dateISO: `2026-01-${String(seed.n + 9).padStart(2, "0")}`,
      viewed: seed.viewed ?? true,
      hnoId: `WP-24hno-${String(seed.n)}-24x`,
      csn: `WP-24csn-${String(seed.n)}-24x`,
      reason: seed.reason ?? `Example letter ${String(seed.n)}`,
      ...(seed.withAuthor !== false && {
        depId: "WP-24dep-1-24x",
        empId: "WP-24emp-9-24x",
      }),
    })),
    users: { "WP-24emp-9-24x": { empId: "WP-24emp-9-24x", name: "Example Nurse", photoUrl: "" } },
    departments: { "WP-24dep-1-24x": { depId: "WP-24dep-1-24x", name: "Example Letters Dept" } },
  };
}

export interface DocSeed {
  n: number;
  isNew?: boolean;
  docType?: string;
  docDesc?: string;
  docExt?: string;
}

export function documentsAnswer(seeds: DocSeed[]): Record<string, unknown> {
  return {
    documents: seeds.map((seed) => ({
      blobCat: "1",
      dcsID: `WP-24dcs-${String(seed.n)}-24x`,
      docID: `WP-24doc-${String(seed.n)}-24x`,
      date: `2/${String((seed.n % 27) + 1)}/2026`,
      dateRaw: String(50_000 + seed.n),
      dat: `WP-24dat-${String(seed.n)}-24x`,
      docExt: seed.docExt ?? "PDF",
      docDesc: seed.docDesc ?? `Example document ${String(seed.n)}`,
      docType: seed.docType ?? "Invented Type",
      pendingApprovalStatus: 0,
      rejectionReasonFreetext: "",
      wasESigned: false,
      downloadOnly: false,
      new: seed.isNew ?? false,
      isExpired: false,
      pendingRequiredSignatures: false,
      onlyAllowedPreview: false,
    })),
  };
}

// --- test results -----------------------------------------------------------------------

export interface ResultSeed {
  n: number;
  org?: string;
  read?: "Read" | "New";
  unreadComment?: boolean;
  name?: string;
  type?: "LAB" | "IMAGING" | "PROCEDURE";
  /** The result's own instant (ISO); a fixed older one when left out. */
  date?: string;
}

export function resultKey(n: number): string {
  return `WP-24res-${String(n).padStart(3, "0")}-24x`;
}

function resultEntry(seed: ResultSeed): Record<string, unknown> {
  return {
    name: seed.name ?? `Example result ${String(seed.n)}`,
    key: resultKey(seed.n),
    orderMetadata: {
      orderProviderName: "",
      authorizingProviderName: "Dr. Example Orderer",
      authorizingProviderID: ORDERING_CLINICIAN_ID,
      prioritizedInstantISO: seed.date ?? "2026-01-05T15:00:00Z",
      prioritizedInstantDisplay: "Jan 5, 2026",
      resultType: seed.type ?? "LAB",
      read: seed.read ?? "Read",
    },
    resultComponents: [],
    scans: [],
    providerComments: [
      {
        content: {
          wmgId: `WP-24wmg-${String(seed.n)}-24x`,
          isUnread: seed.unreadComment ?? false,
          isRTF: false,
        },
      },
    ],
    hasComment: seed.unreadComment ?? false,
    isAbnormal: false,
  };
}

/** One page of the results list. `more` maps an organisation to its last group key. */
export function resultsPage(
  seeds: ResultSeed[],
  options: { more?: Record<string, string> } = {},
): Record<string, unknown> {
  const more = options.more ?? {};
  const fully = Object.keys(more).length === 0;
  const newResults: Record<string, unknown> = {};
  for (const seed of seeds) newResults[`WP-24other-${String(seed.n)}-24x`] = resultEntry(seed);
  return {
    areResultsFullyLoaded: fully,
    isGroupingFullyLoaded: fully,
    groupBy: "ORDER",
    newResultGroups: seeds.map((seed) => ({
      key: `grp-${resultKey(seed.n)}`,
      resultList: [resultKey(seed.n)],
      organizationID: seed.org ?? LOCAL_ORG,
      sortDate: "2026-01-05T15:00:00Z",
    })),
    organizationLoadMoreInfo: Object.fromEntries(
      Object.entries(more).map(([org, lastGroupKey]) => [
        org,
        { lastGroupKey, uniqueGroupCount: 1 },
      ]),
    ),
    newResults,
    newComments: {},
  };
}

/** A result's details, with the scans it carries. */
export function resultDetailsAnswer(
  seed: ResultSeed,
  scans: { dcsId: string; ext: string }[],
): Record<string, unknown> {
  const entry = resultEntry(seed);
  return {
    orderName: entry.name,
    key: resultKey(seed.n),
    results: [
      {
        ...entry,
        scans: scans.map((scan) => ({ dcsId: scan.dcsId, fileExtension: scan.ext })),
      },
    ],
  };
}

/** A state with the letters, documents and results parts all answering. */
export function documentsState(
  options: {
    letters?: LetterSeed[];
    documents?: DocSeed[];
    results?: ResultSeed[];
  } = {},
): PagesState {
  const state = newState();
  state.answers.set(PATHS.lettersList, lettersAnswer(options.letters ?? []));
  state.answers.set(PATHS.otherDocuments, documentsAnswer(options.documents ?? []));
  state.answers.set(PATHS.resultsCommunity, { organizations: organizations() });
  state.resultPages.push(resultsPage(options.results ?? []));
  return state;
}
