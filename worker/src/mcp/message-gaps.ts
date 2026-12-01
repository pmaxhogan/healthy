/**
Why a Message Center read was only partial, explained.

The portal crawl records reason codes and counts (`worker/src/ehr/mychart/
messages.ts`), never an organisation's name, and `portal_message_sync.gaps_json`
keeps them. This module turns each into what an assistant needs to tell a known,
standing limitation from something that is actually wrong: a plain-words
`meaning` and whether the reason is `expected`.

`expected` means "a known limitation of how the portal lists linked
organisations, present on every read of that portal, nothing to repair". It is
true only for `external_org_unsummarised`. Every other reason says a row or a
list could not be read, which is worth a look. An unknown code (one a later
version wrote and this one cannot explain) is never `expected`.
*/

import type { PortalMessageSyncEntry } from "./deps.ts";

/** One reason a read was partial, in one folder, with what it means. */
export interface CoveragePart {
  /** The portal's folder: `conversations`, `archive`, ...; a ModMed portal's `inbox`, `sent`. */
  folder: string;
  /** A stable code. */
  reason: string;
  /** How many, in the unit `meaning` names. */
  count: number;
  /** What the reason means, in plain words. */
  meaning: string;
  /** True for a known standing limitation of the portal, false for anything else. */
  expected: boolean;
  /**
  True for a problem that has lasted on the same items for days (the portal
  list pages' `details_stuck`, `unparsed_standing`): still a problem
  (`expected: false`), but no longer holding change tracking's baseline.
  Absent elsewhere.
  */
  standing?: boolean;
}

interface ReasonInfo {
  meaning: string;
  expected: boolean;
}

const REASONS: Readonly<Record<string, ReasonInfo>> = {
  external_org_unsummarised: {
    meaning:
      "The portal sent no summary for this many linked organisations in this folder, so " +
      "their conversations may be missing from the stored copy (count is organisations). " +
      "The portal does this for linked organisations on its own; it is not a fault of this server.",
    expected: true,
  },
  messages_unparsed: {
    meaning:
      "This many messages inside conversations could not be read and were left out " +
      "(count is messages). The rest of those conversations is stored.",
    expected: false,
  },
  thread_unparsed: {
    meaning:
      "No message of this many conversations could be read, so they were left out entirely " +
      "(count is conversations).",
    expected: false,
  },
  undated: {
    meaning: "This many messages had no readable date and were left out (count is messages).",
    expected: false,
  },
  list_short: {
    meaning:
      "The portal's list ended before the total it reported, so older messages in this " +
      "folder may be missing (count is lists).",
    expected: false,
  },
};

const UNKNOWN: ReasonInfo = {
  meaning: "A reason this server version cannot explain; the read was partial.",
  expected: false,
};

/**
The recorded gaps of one read as coverage parts, explained. When the stored reasons
could not be read, one part says so under `gaps_unreadable`: the read was partial and
that is all that is known.
*/
export function partsOf(sync: PortalMessageSyncEntry): CoveragePart[] {
  if (sync.gapsUnreadable === true) {
    return [
      {
        folder: "unknown",
        reason: "gaps_unreadable",
        count: 1,
        meaning:
          "The read was partial, and the record of why could not be read back; the next read replaces it.",
        expected: false,
      },
    ];
  }
  return sync.gaps.map((gap) => {
    const info = Object.hasOwn(REASONS, gap.reason) ? (REASONS[gap.reason] ?? UNKNOWN) : UNKNOWN;
    return {
      folder: gap.folder,
      reason: gap.reason,
      count: gap.count,
      meaning: info.meaning,
      expected: info.expected,
    };
  });
}
