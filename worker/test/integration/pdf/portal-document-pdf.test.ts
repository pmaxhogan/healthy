// `get_portal_document_content` on a PDF and on an HTML document, in real workerd,
// through the REAL MyChart client and a counting stub portal. In the `integration-pdf`
// project because it evaluates the PDF reader (see worker/vitest.config.ts); the TIFF
// half and the refusals are in `mcp/portal-document-content.test.ts`.

import { beforeEach, describe, expect, it } from "vitest";

import { writePdf } from "../../unit/lib/render/pdf-writer.ts";
import { detailsFor, file, html } from "../portal/document-stub.ts";
import { call, documentWorld, idOf, myDocument, seedDocuments } from "../portal/document-world.ts";

import type { DocumentWorld } from "../portal/document-world.ts";

const TOOL = "get_portal_document_content";

const world = {} as DocumentWorld;

beforeEach(async () => {
  Object.assign(world, await documentWorld());
});

describe("get_portal_document_content on a PDF", () => {
  it("fetches it once and answers its text page by page, then from storage", async () => {
    const pdf = await writePdf([
      { lines: ["Invented first page"] },
      { lines: ["Invented second page"], flate: true },
    ]);
    world.stub.details = () => detailsFor("PDF");
    world.stub.download = () => file(pdf, "application/pdf");
    await seedDocuments(world.repos(), world.healthSystemId, [myDocument("paper-a", "PDF")]);
    const id = await idOf(world.repos(), world.healthSystemId, "paper-a");

    const first = await call(world.client, TOOL, { id });

    expect(first.isError, first.text).toBe(false);
    expect(first.items[0]).toMatchObject({
      status: "stored",
      servedFrom: "portal",
      detectedType: "application/pdf",
      pageCount: 2,
      pages: [
        { page: 1, chars: 19, hasText: true },
        { page: 2, chars: 20, hasText: true },
      ],
    });
    expect(String(first.items[0]?.text)).toContain("--- page 2 of 2 ---\nInvented second page");
    expect(world.stub.requests).toHaveLength(3);

    const second = await call(world.client, TOOL, { id, pages: [2], page: 1 });
    expect(second.items[0]).toMatchObject({ servedFrom: "store", pages: [{ page: 2 }] });
    expect(second.warnings).toContain("argument_ignored:page");
    expect(world.stub.requests).toHaveLength(3);

    const past = await call(world.client, TOOL, { id, pages: [5] });
    expect(past.error).toBe("invalid_page");
    expect(past.text).toContain("2-page");
  });

  it("does not fetch a PDF whose text the owner's rules withhold", async () => {
    await world.repos().mcpPolicy.add("field", "DocumentReference.text");
    await seedDocuments(world.repos(), world.healthSystemId, [myDocument("paper-b", "PDF")]);
    const id = await idOf(world.repos(), world.healthSystemId, "paper-b");

    const answer = await call(world.client, TOOL, { id });

    expect(answer.items[0]).toMatchObject({ status: "not_fetched", code: "content_withheld" });
    expect(answer.items[0]).not.toHaveProperty("text");
    expect(world.stub.requests).toHaveLength(0);
  });

  it("reads an HTML document served at its download URL as text", async () => {
    world.stub.details = () => detailsFor("HTML");
    world.stub.download = () =>
      html("<html><body><h1>Invented notice</h1><p>Plain words.</p></body></html>");
    await seedDocuments(world.repos(), world.healthSystemId, [myDocument("notice-a", "HTML")]);
    const id = await idOf(world.repos(), world.healthSystemId, "notice-a");

    const answer = await call(world.client, TOOL, { id });

    expect(answer.items[0]).toMatchObject({ status: "stored", detectedType: "text/html" });
    expect(String(answer.items[0]?.text)).toContain("Plain words.");
    expect(String(answer.items[0]?.text)).not.toContain("<p>");
    expect(world.stub.requests).toHaveLength(3);

    // Read again within the day: from storage. After it: fetched again, because a
    // page served at a download URL is not trusted for good.
    const soon = await call(world.client, TOOL, { id });
    expect(soon.items[0]).toMatchObject({ servedFrom: "store" });
    world.advance(24 * 60 * 60 + 1);
    const later = await call(world.client, TOOL, { id });
    expect(later.items[0]).toMatchObject({ servedFrom: "portal" });
    expect(world.stub.requests).toHaveLength(6);
  });
});
