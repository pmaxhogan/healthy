// What the portal's list pages hand the change registry: digests that a new
// session's tokens never move, a document's read flag kept out of its digest,
// and the one rule for when a page's read may end its type's baseline. Every
// value is synthetic.

import { describe, expect, it } from "vitest";

import {
  documentDigestInput,
  documentHasBlanks,
  orderHasBlanks,
  orderDigestInput,
  pageReadMayEndBaseline,
  referralDigestInput,
  referralHasBlanks,
  steadyDocument,
  steadyOrder,
  steadyReferral,
} from "../../../src/db/portal-page-changes.ts";

import type {
  PageGap,
  PortalDocument,
  PortalOrder,
  PortalReferral,
} from "../../../src/ehr/mychart/index.ts";

const REFERRAL: PortalReferral = {
  identity: "rfl:100000001",
  listDigest: "list-a",
  referralNumber: "100000001",
  statusCode: "2",
  authorizationVisible: false,
  detailed: true,
  services: [{ code: "10001", description: "INVENTED SERVICE EXAMPLE" }],
};

const ORDER: PortalOrder = {
  identity: "ord:abc#1",
  name: "EXAMPLE LAB PANEL",
  orderedOn: "2026-01-12",
  anytime: false,
  approximate: false,
  standing: false,
  external: false,
};

const DOCUMENT: PortalDocument = {
  identity: "doc:abc#1",
  kind: "document",
  title: "Invented Paperwork Example",
  docType: "Invented Form Type",
  date: "2026-01-15",
  unread: true,
  fileExtension: "PDF",
  external: false,
  handle: { dcsId: "WP-24dcs-a-24x", docId: "WP-24doc-a-24x", organizationId: "" },
};

describe("the list pages' change digests", () => {
  it("are not moved by a new session's tokens", () => {
    expect(
      documentDigestInput({
        ...DOCUMENT,
        handle: { dcsId: "WP-24dcs-b-24x", docId: "WP-24doc-b-24x", organizationId: "" },
      }),
    ).toBe(documentDigestInput(DOCUMENT));
    expect(referralDigestInput({ ...REFERRAL, listDigest: "list-b" })).toBe(
      referralDigestInput(REFERRAL),
    );
    expect(referralDigestInput({ ...REFERRAL, detailsError: "portal_parse_failed" })).toBe(
      referralDigestInput(REFERRAL),
    );
    for (const input of [
      documentDigestInput(DOCUMENT),
      referralDigestInput(REFERRAL),
      orderDigestInput(ORDER),
    ]) {
      expect(input).not.toContain("WP-24");
    }
  });

  it("do not depend on the order an item's fields were assembled in", () => {
    const reordered = Object.fromEntries(Object.entries(ORDER).toReversed()) as PortalOrder;
    expect(orderDigestInput(reordered)).toBe(orderDigestInput(ORDER));
  });

  it("leave a document's read flag to its status", () => {
    expect(documentDigestInput({ ...DOCUMENT, unread: false })).toBe(documentDigestInput(DOCUMENT));
    expect(documentDigestInput({ ...DOCUMENT, title: "Another invented title" })).not.toBe(
      documentDigestInput(DOCUMENT),
    );
  });

  it("move when what the item says moves", () => {
    expect(orderDigestInput({ ...ORDER, latestDate: "2026-04-01" })).not.toBe(
      orderDigestInput(ORDER),
    );
    expect(referralDigestInput({ ...REFERRAL, validThrough: "2026-09-01" })).not.toBe(
      referralDigestInput(REFERRAL),
    );
  });
});

function gap(reason: PageGap["reason"]): PageGap {
  return { part: "x", reason, count: 1 };
}

describe("pageReadMayEndBaseline", () => {
  it("ends a baseline on a whole read with no gap, or only standing ones", () => {
    expect(pageReadMayEndBaseline({ complete: true, gaps: [] })).toBe(true);
    expect(
      pageReadMayEndBaseline({
        complete: true,
        gaps: [gap("unread_not_opened"), gap("absence_unconfirmed")],
      }),
    ).toBe(true);
  });

  it.each([
    "backfill_pending",
    "details_failed",
    "session_ended",
    "portal_refused",
    "unparsed",
  ] as const)("waits while a read has %s", (reason) => {
    expect(pageReadMayEndBaseline({ complete: true, gaps: [gap(reason)] })).toBe(false);
  });

  it("waits on a read that could not prove its list whole", () => {
    expect(pageReadMayEndBaseline({ complete: false, gaps: [] })).toBe(false);
  });
});

describe("blank never overwrites known", () => {
  const known: PortalDocument = { ...DOCUMENT, fileExtension: "PDF", unread: false };
  /** The flake a live read showed: extension blank, download-only flipped on. */
  const flaky: PortalDocument = {
    ...known,
    downloadOnly: true,
    handle: { dcsId: "WP-24dcs-a-24x", docId: "WP-24doc-a-24x", organizationId: "" },
  };
  delete flaky.fileExtension;

  it("keeps a document's stored extension and offer flags when a read blanks the extension", () => {
    const steadied = steadyDocument(flaky, known);
    expect(steadied.fileExtension).toBe("PDF");
    expect(steadied).not.toHaveProperty("downloadOnly");
    expect(steadied.handle?.fileExtension).toBe("PDF");
    expect(documentDigestInput(steadied)).toBe(documentDigestInput(known));
  });

  it("trusts no offer flag read beside a blank extension when nothing is stored", () => {
    const steadied = steadyDocument(flaky, undefined);
    expect(steadied).not.toHaveProperty("fileExtension");
    expect(steadied).not.toHaveProperty("downloadOnly");
  });

  it("takes a read with its extension as it is, flags and all", () => {
    const read: PortalDocument = { ...known, fileExtension: "TIF", downloadOnly: true };
    expect(steadyDocument(read, known)).toStrictEqual(read);
  });

  it("keeps a letter's author and department, and an order's clinician and organisation", () => {
    const letter: PortalDocument = {
      ...DOCUMENT,
      kind: "letter",
      author: "Dr. Ada Example",
      department: "Example Clinic Department",
    };
    const blank: PortalDocument = { ...letter };
    delete blank.author;
    delete blank.department;
    expect(steadyDocument(blank, letter)).toMatchObject({
      author: "Dr. Ada Example",
      department: "Example Clinic Department",
    });
    const order: PortalOrder = {
      ...ORDER,
      category: "Lab",
      orderedBy: "Dr. Ada Example",
      external: true,
      organization: "Sample Partner Health",
    };
    const blankOrder: PortalOrder = { ...order };
    delete blankOrder.orderedBy;
    delete blankOrder.organization;
    delete blankOrder.category;
    expect(steadyOrder(blankOrder, order)).toStrictEqual(order);
    expect(orderHasBlanks(blankOrder)).toBe(true);
    expect(orderHasBlanks(order)).toBe(false);
  });
});

describe("the audited digests and blanks", () => {
  it("leave a referral's details arriving, and the portal-wide authorization flag, out of its digest", () => {
    const listed: PortalReferral = { ...REFERRAL, detailed: false };
    expect(referralDigestInput({ ...listed, detailed: true })).toBe(referralDigestInput(listed));
    expect(referralDigestInput({ ...listed, authorizationVisible: true })).toBe(
      referralDigestInput(listed),
    );
    expect(referralDigestInput({ ...listed, authorizationCount: 1 })).not.toBe(
      referralDigestInput(listed),
    );
  });

  it("keeps a referral's names when its list leaves them blank", () => {
    const known: PortalReferral = {
      ...REFERRAL,
      referredBy: { name: "Dr. Ada Example" },
      referredTo: { name: "Dr. Bo Sample", facility: "Example Annex" },
    };
    const blank: PortalReferral = { ...known, referredBy: {}, referredTo: { department: "X" } };
    expect(referralHasBlanks(blank)).toBe(true);
    expect(steadyReferral(blank, known)).toMatchObject({
      referredBy: { name: "Dr. Ada Example" },
      referredTo: { name: "Dr. Bo Sample", facility: "Example Annex", department: "X" },
    });
  });

  it("keeps a scan another organisation's when one read's lookup reads it as local", () => {
    const scan: PortalDocument = { ...DOCUMENT, kind: "result_scan", external: true };
    const flicker: PortalDocument = { ...scan, external: false };
    expect(documentHasBlanks(flicker)).toBe(true);
    expect(steadyDocument(flicker, scan).external).toBe(true);
    expect(documentDigestInput(flicker)).toBe(documentDigestInput(scan));
  });

  it("ends a baseline past a problem that has stood for days, never past a fresh one", () => {
    expect(
      pageReadMayEndBaseline({
        complete: false,
        gaps: [gap("unparsed_standing"), gap("details_stuck")],
      }),
    ).toBe(true);
    expect(pageReadMayEndBaseline({ complete: true, gaps: [gap("details_failed")] })).toBe(false);
    expect(pageReadMayEndBaseline({ complete: true, gaps: [gap("pass_deadline")] })).toBe(false);
  });
});
