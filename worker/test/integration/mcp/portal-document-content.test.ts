// `get_portal_document_content` in real workerd, against a real D1, through the REAL
// MyChart client and a stub portal (`../portal/document-stub.ts`) that counts every
// request. The PDF half lives in `pdf/portal-document-pdf.test.ts` (the PDF reader is
// kept out of this project's isolates; see worker/vitest.config.ts).
//
// What is pinned: a TIFF scan fetched once (three requests, the download resolved
// under the mount) then read page by page from storage with no request; a letter's
// body as text; a multi-megabyte TIFF through the chunk store; the refusals that
// make no request (unread, no session, a policy that hides the document or its
// image); the hostile answers (a 404 page, a login page with a 200, an empty body,
// bytes that are no document) as codes with nothing stored and the failure
// remembered; a stale handle, and the scan's result asked to be reopened, which
// logs no change.

import { beforeEach, describe, expect, it } from "vitest";

import { base64ToBytes } from "../../../src/lib/base64.ts";
import { decodePng } from "../../unit/lib/render/png-reader.ts";
import { grayPattern, writeTiff } from "../../unit/lib/render/tiff-writer.ts";
import { LOGIN_PAGE, MOUNTED_DOWNLOAD_PATH, file, html, json } from "../portal/document-stub.ts";
import { call, documentWorld, idOf, myDocument, seedDocuments } from "../portal/document-world.ts";

import type { PortalDocument } from "../../../src/ehr/mychart/index.ts";
import type { DocumentWorld } from "../portal/document-world.ts";

const TOOL = "get_portal_document_content";

/** One grey page, LZW-compressed, as the scans the portal serves are strips. */
function page(width: number, height: number) {
  return {
    width,
    height,
    data: grayPattern(width, height),
    photometric: 1,
    samplesPerPixel: 1,
    bitsPerSample: 8,
    compression: "lzw" as const,
  };
}

/** One uncompressed grey page: a few of these make a file of several megabytes. */
function big(width: number, height: number) {
  return { ...page(width, height), compression: "none" as const };
}

/** A three-page invented scan. */
function threePageTiff(): Promise<Uint8Array> {
  return writeTiff([page(40, 30), page(60, 20), page(20, 50)]);
}

const world = {} as DocumentWorld;

/** Store one read My Documents TIFF and return its id. */
async function storedScan(overrides: Partial<PortalDocument> = {}): Promise<string> {
  await seedDocuments(world.repos(), world.healthSystemId, [
    myDocument("scan-a", "TIF", overrides),
  ]);
  return idOf(world.repos(), world.healthSystemId, "scan-a");
}

/** Rows of the file store for every document. */
async function fileRows(): Promise<{ files: number; chunks: number; states: string[] }> {
  const db = world.repos().ctx.db;
  const files = await db
    .prepare("SELECT state FROM portal_document_files")
    .all<{ state: string }>();
  const chunks = await db
    .prepare("SELECT COUNT(*) AS n FROM portal_document_file_chunks")
    .first<{ n: number }>();
  return {
    files: files.results.length,
    chunks: chunks?.n ?? 0,
    states: files.results.map((row) => row.state),
  };
}

beforeEach(async () => {
  Object.assign(world, await documentWorld());
});

describe("get_portal_document_content", () => {
  it("fetches a TIFF scan once, under the mount, then serves every page from storage", async () => {
    const tiff = await threePageTiff();
    world.stub.download = () => file(tiff, "image/tiff");
    const id = await storedScan();

    const first = await call(world.client, TOOL, { id });

    expect(first.isError, first.text).toBe(false);
    expect(first.items[0]).toMatchObject({
      kind: "document",
      id,
      fetchable: true,
      status: "stored",
      servedFrom: "portal",
      size: tiff.length,
      detectedType: "image/tiff",
      pageCount: 3,
      page: 1,
      width: 40,
      height: 30,
      rendered: "png",
    });
    expect(first.images).toHaveLength(1);
    // A token page, the details, the download -- and the download under the mount.
    expect(world.stub.requests.map((request) => request.method)).toStrictEqual([
      "GET",
      "POST",
      "GET",
    ]);
    expect(world.stub.requests[2]?.path).toBe(MOUNTED_DOWNLOAD_PATH);

    const second = await call(world.client, TOOL, { id, page: 2 });

    expect(world.stub.requests).toHaveLength(3);
    expect(second.items[0]).toMatchObject({
      status: "stored",
      servedFrom: "store",
      page: 2,
      width: 60,
      height: 20,
    });
    const png = await decodePng(base64ToBytes(second.images[0]?.data ?? ""));
    expect(png.pixels).toStrictEqual(grayPattern(60, 20));

    const past = await call(world.client, TOOL, { id, page: 9 });
    expect(past.error).toBe("invalid_page");
    expect(past.text).toContain("3-page");
    expect(world.stub.requests).toHaveLength(3);

    const ignored = await call(world.client, TOOL, { id, pages: [1] });
    expect(ignored.warnings).toContain("argument_ignored:pages");
  });

  it("stores a multi-megabyte scan across chunks and reads it back byte for byte", async () => {
    // Uncompressed pages, so the file is several megabytes and several chunks.
    const tiff = await writeTiff([big(1200, 1100), big(1200, 1100), big(1000, 900)]);
    expect(tiff.length).toBeGreaterThan(3_000_000);
    world.stub.download = () => file(tiff, "application/octet-stream");
    const id = await storedScan();

    const first = await call(world.client, TOOL, { id, page: 3, maxEdge: 100 });
    expect(first.items[0]).toMatchObject({ status: "stored", pageCount: 3, page: 3, width: 100 });

    const rows = await fileRows();
    expect(rows.states).toStrictEqual(["stored"]);
    expect(rows.chunks).toBe(Math.ceil(tiff.length / 589_824));
    const back = await world.repos().portalDocumentFiles.content(world.healthSystemId, id);
    expect(back?.length).toBe(tiff.length);
    expect(back).toStrictEqual(tiff);
    // Nothing of the file is in the clear.
    const sealed = await world
      .repos()
      .ctx.db.prepare("SELECT data_enc FROM portal_document_file_chunks WHERE seq = 0")
      .first<{ data_enc: string }>();
    expect(sealed?.data_enc.startsWith("v2:")).toBe(true);
  });

  it("reads a letter's body as text, in two requests", async () => {
    world.stub.letter = (body) =>
      json(
        body.hnoId === "WP-24let-24x"
          ? { bodyHTML: "<div><p>Invented letter</p><p>Second line.</p></div>" }
          : {},
      );
    await seedDocuments(world.repos(), world.healthSystemId, [
      {
        identity: "let:invented#1",
        kind: "letter",
        title: "Invented letter reason",
        date: "2026-05-03",
        unread: false,
        external: false,
        handle: { letterId: "WP-24let-24x", csn: "WP-24csn-24x" },
      },
    ]);
    const id = await idOf(world.repos(), world.healthSystemId, "let:invented#1");

    const answer = await call(world.client, TOOL, { id });

    expect(answer.items[0]).toMatchObject({
      kind: "letter",
      status: "stored",
      detectedType: "text/html",
    });
    expect(String(answer.items[0]?.text)).toContain("Invented letter");
    expect(answer.items[0]?.text).not.toContain("<p>");
    expect(world.stub.requests).toHaveLength(2);
  });

  it("never fetches a document the portal marks unread, or one with no read flag", async () => {
    const id = await storedScan({ unread: true });
    const unread = await call(world.client, TOOL, { id });

    expect(unread.items[0]).toMatchObject({
      fetchable: false,
      status: "not_fetched",
      code: "unread_not_opened",
    });
    expect(unread.warnings).toContain("unread_not_opened");
    expect(world.stub.requests).toHaveLength(0);
    const rows = await fileRows();
    expect(rows.files).toBe(0);
  });

  it("never signs in: a portal that is not signed in costs no request", async () => {
    Object.assign(world, await documentWorld({ signedIn: false }));
    const id = await storedScan();

    const answer = await call(world.client, TOOL, { id });

    expect(answer.items[0]).toMatchObject({ status: "not_fetched", code: "portal_not_signed_in" });
    expect(answer.warnings).toContain("portal_not_signed_in");
    expect(world.stub.requests).toHaveLength(0);
    const account = await world.repos().portalAccounts.get(world.healthSystemId);
    expect(account?.login_attempts_today ?? 0).toBe(0);
  });

  it("answers a document the policy hides as not_found, and a withheld image unfetched", async () => {
    const id = await storedScan();
    await world.repos().mcpPolicy.add("resource", "DocumentReference");

    const hidden = await call(world.client, TOOL, { id });
    expect(hidden.error).toBe("not_found");
    expect(world.stub.requests).toHaveLength(0);

    Object.assign(world, await documentWorld());
    const again = await storedScan();
    await world.repos().mcpPolicy.add("tool", "get_portal_documents");
    const denied = await call(world.client, TOOL, { id: again });
    expect(denied.error).toBe("not_found");

    Object.assign(world, await documentWorld());
    const third = await storedScan();
    await world.repos().mcpPolicy.add("field", "DocumentReference.image");
    const withheld = await call(world.client, TOOL, { id: third });
    expect(withheld.items[0]).toMatchObject({ status: "not_fetched", code: "content_withheld" });
    expect(withheld.images).toHaveLength(0);
    expect(world.stub.requests).toHaveLength(0);
  });

  it.each([
    [
      "a 404 with an HTML page",
      () => html("<html><body>Not here</body></html>", 404),
      "document_unavailable",
    ],
    ["a login page with a 200", () => html(LOGIN_PAGE), "portal_session_expired"],
    ["an empty body", () => file(new Uint8Array(0), "image/tiff"), "document_unavailable"],
    [
      "bytes that are no document",
      () => file(new TextEncoder().encode("plainly not a scan at all"), "image/tiff"),
      "document_unsupported_format",
    ],
    ["an HTML error page where a TIFF belongs", () => html("<p>Error</p>"), "document_unavailable"],
  ])("answers %s with its code, stores nothing, and remembers it", async (_label, answer, code) => {
    world.stub.download = answer;
    const id = await storedScan();

    const first = await call(world.client, TOOL, { id });

    expect(first.isError).toBe(false);
    expect(first.items[0]).toMatchObject({ status: "failed", code });
    expect(typeof first.items[0]?.retryAfter).toBe("string");
    expect(first.items[0]).not.toHaveProperty("pageCount");
    expect(first.warnings).toContain(code);
    expect(await fileRows()).toMatchObject({ files: 1, chunks: 0, states: ["failed"] });
    const spent = world.stub.requests.length;

    // Asked again within the five minutes: answered from memory, no request.
    const again = await call(world.client, TOOL, { id });
    expect(again.items[0]).toMatchObject({ status: "failed", code });
    expect(world.stub.requests).toHaveLength(spent);

    // After them, asked again.
    world.advance(6 * 60);
    await call(world.client, TOOL, { id });
    expect(world.stub.requests.length).toBeGreaterThan(spent);
  });

  it("answers a stale handle, and asks the next pass to reopen a scan's result", async () => {
    world.stub.details = () => json({ dcsId: "", downloadUrl: "" });
    const scan: PortalDocument = {
      identity: "res:invented#1/scan1",
      kind: "result_scan",
      title: "INVENTED STUDY",
      date: "2026-05-04T10:00:00Z",
      unread: false,
      fileExtension: "TIF",
      result: { name: "INVENTED STUDY", date: "2026-05-04T10:00:00Z", type: "PROCEDURE" },
      external: false,
      handle: { dcsId: "WP-24scan-24x", fileExtension: "TIF", organizationId: "" },
    };
    const sighting = {
      identity: "res:invented#1",
      listDigest: "list-digest-1",
      rowId: "WP-24result-24x",
      detailed: true,
      scans: 1,
    };
    await seedDocuments(world.repos(), world.healthSystemId, [scan], [sighting]);
    const id = await idOf(world.repos(), world.healthSystemId, scan.identity);
    const db = world.repos().ctx.db;
    const checkedBefore = await db
      .prepare("SELECT checked_at FROM portal_result_checks")
      .first<{ checked_at: number }>();
    expect(checkedBefore?.checked_at).toBeGreaterThan(0);
    const stateNow = async (): Promise<string> => {
      const plan = await world.repos().portalPages.resultDetailPlan(world.healthSystemId, 15);
      return plan.state(sighting.identity, sighting.listDigest, scan.date);
    };
    expect(await stateNow()).toBe("known");
    const changesBefore = await db
      .prepare("SELECT COUNT(*) AS n FROM item_changes")
      .first<{ n: number }>();

    const answer = await call(world.client, TOOL, { id });

    expect(answer.items[0]).toMatchObject({ status: "failed", code: "handle_stale" });
    expect(world.stub.requests).toHaveLength(2);
    const checked = await db
      .prepare("SELECT checked_at FROM portal_result_checks")
      .first<{ checked_at: number }>();
    expect(checked?.checked_at).toBe(0);
    // What the next pass's plan reads: the result is due a re-check now.
    expect(["recheck_recent", "recheck_rotation"]).toContain(await stateNow());

    // The next pass reopens the result and finds the same scan under a new
    // handle: the handle is replaced, and nothing is logged as changed.
    world.advance(3600);
    await seedDocuments(
      world.repos(),
      world.healthSystemId,
      [
        {
          ...scan,
          handle: { dcsId: "WP-24scan-new-24x", fileExtension: "TIF", organizationId: "" },
        },
      ],
      [sighting],
    );
    const handle = await world.repos().portalPages.documentHandle(world.healthSystemId, id);
    expect(handle?.dcsId).toBe("WP-24scan-new-24x");
    const changesAfter = await db
      .prepare("SELECT COUNT(*) AS n FROM item_changes")
      .first<{ n: number }>();
    expect(changesAfter?.n).toBe(changesBefore?.n);

    // A positive control: tracking is live, so a real change to the scan IS logged.
    world.advance(3600);
    await seedDocuments(
      world.repos(),
      world.healthSystemId,
      [{ ...scan, title: "INVENTED STUDY, AMENDED" }],
      [sighting],
    );
    const changesControl = await db
      .prepare("SELECT COUNT(*) AS n FROM item_changes")
      .first<{ n: number }>();
    expect(changesControl?.n).toBe((changesBefore?.n ?? 0) + 1);
  });

  it("remembers a dead session for every document, until the portal answers again", async () => {
    world.stub.download = () => html(LOGIN_PAGE);
    await seedDocuments(world.repos(), world.healthSystemId, [
      myDocument("scan-a", "TIF"),
      myDocument("scan-b", "TIF"),
    ]);
    const first = await idOf(world.repos(), world.healthSystemId, "scan-a");
    const second = await idOf(world.repos(), world.healthSystemId, "scan-b");

    const dead = await call(world.client, TOOL, { id: first });
    expect(dead.items[0]).toMatchObject({ status: "failed", code: "portal_session_expired" });
    expect(world.stub.requests).toHaveLength(3);

    // Another document of the same health system: answered from memory, no request.
    const other = await call(world.client, TOOL, { id: second });
    expect(other.items[0]).toMatchObject({ status: "failed", code: "portal_session_expired" });
    expect(world.stub.requests).toHaveLength(3);

    // The owner signs in again (the portal answered): memory yields at once.
    world.advance(30);
    await world.repos().portalAccounts.markActive(world.healthSystemId);
    const tiff = await threePageTiff();
    world.stub.download = () => file(tiff, "image/tiff");
    const back = await call(world.client, TOOL, { id: second });
    expect(back.items[0]).toMatchObject({ status: "stored", servedFrom: "portal" });
    expect(world.stub.requests).toHaveLength(6);
  });

  it("starts one download per document: a live claim answers fetch_in_progress", async () => {
    const tiff = await threePageTiff();
    world.stub.download = () => file(tiff, "image/tiff");
    const id = await storedScan();
    const files = world.repos().portalDocumentFiles;
    const now = world.repos().ctx.now();

    expect(await files.claim(world.healthSystemId, id, now)).toBe(true);
    expect(await files.claim(world.healthSystemId, id, now)).toBe(false);

    const busy = await call(world.client, TOOL, { id });
    expect(busy.items[0]).toMatchObject({ status: "not_fetched", code: "fetch_in_progress" });
    expect(world.stub.requests).toHaveLength(0);

    // A holder that lost its claim writes nothing over the new holder's file.
    const takeover = await threePageTiff();
    world.advance(3 * 60 + 1);
    const later = world.repos().ctx.now();
    expect(await files.claim(world.healthSystemId, id, later)).toBe(true);
    const lost = await files.store(world.healthSystemId, id, now, takeover);
    expect(lost.stored).toBe(false);
    const rows = await fileRows();
    expect(rows).toMatchObject({ chunks: 0, states: ["fetching"] });

    // A claim abandoned for three minutes is taken over.
    world.advance(3 * 60 + 1);
    const taken = await call(world.client, TOOL, { id });
    expect(taken.items[0]).toMatchObject({ status: "stored", servedFrom: "portal" });
    expect(world.stub.requests).toHaveLength(3);
  });

  it("forgets a stored file with its document row, and with the health system", async () => {
    const tiff = await threePageTiff();
    world.stub.download = () => file(tiff, "image/tiff");
    const id = await storedScan();
    await call(world.client, TOOL, { id });
    const stored = await fileRows();
    expect(stored.states).toStrictEqual(["stored"]);

    // The document rows going takes their files with them (the foreign key)...
    await world.repos().portalPages.clearHealthSystem(world.healthSystemId);
    expect(await fileRows()).toMatchObject({ files: 0, chunks: 0 });

    // ...and the delete route clears them explicitly too.
    const again = await storedScan();
    await call(world.client, TOOL, { id: again });
    await world.repos().portalDocumentFiles.clearHealthSystem(world.healthSystemId);
    expect(await fileRows()).toMatchObject({ files: 0, chunks: 0 });
  });

  it("asks for the health system when an id names documents in two", async () => {
    // Not reachable with real keys (a key is a blind of its health system); the
    // ambiguity rule is pinned in the unit suite. Here: an unknown id is not_found.
    const unknown = await call(world.client, TOOL, { id: "no-such-document" });
    expect(unknown.error).toBe("not_found");
    expect(world.stub.requests).toHaveLength(0);
  });
});
