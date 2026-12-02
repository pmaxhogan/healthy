// `get_portal_document_content` against in-memory deps: which documents it will try
// to fetch, what it asks the fetch for, and how it answers each outcome. The fetch
// itself (storage, the portal, the bytes) is the workerd suites' business
// (`test/integration/mcp/portal-document-content.test.ts`); here `portalDocumentContent`
// is a script and every request it is asked for is recorded.
//
// Every value is invented.

import { describe, expect, it } from "vitest";

import { documentFetchRefusal } from "../../../src/ehr/mychart/index.ts";
import { AppError } from "../../../src/lib/errors.ts";
import { previewDraft, sampleStructure } from "../../../src/mcp/policy-sample.ts";
import { fetchFailureCode, judgeContent } from "../../../src/mcp/portal-document-judge.ts";
import { buildRules } from "../../../src/policy/rules.ts";
import { grayPattern, writeTiff } from "../lib/render/tiff-writer.ts";

import {
  HEALTH_SYSTEM_A,
  HEALTH_SYSTEM_B,
  NOW,
  callTool,
  connectTools,
  fakeDeps,
  fakeState,
} from "./helpers.ts";
import { document, record } from "./portal-page-fixtures.ts";

import type { PortalDocumentHandle } from "../../../src/ehr/mychart/index.ts";
import type { PortalDocumentFetchResult } from "../../../src/mcp/deps.ts";
import type { FakeOverrides } from "./helpers.ts";

const TOOL = "get_portal_document_content";

const HANDLE: PortalDocumentHandle = {
  dcsId: "WP-24dcs-0001-24x",
  fileExtension: "TIF",
  organizationId: "",
};

/** A read TIFF document with a handle, in health system A. */
function worldWith(overrides: FakeOverrides = {}) {
  const readScan = record("doc-1", document({ unread: false, fileExtension: "TIF" }));
  const state = fakeState({
    portalDocuments: new Map([[HEALTH_SYSTEM_A, [readScan]]]),
    documentHandles: new Map([[HEALTH_SYSTEM_A, new Map([["doc-1", HANDLE]])]]),
    ...overrides,
  });
  return state;
}

async function ask(state: ReturnType<typeof worldWith>, args: Record<string, unknown>) {
  const client = await connectTools(fakeDeps(state));
  return callTool(client, TOOL, args);
}

function tiffPage(width: number, height: number) {
  return {
    width,
    height,
    data: grayPattern(width, height),
    photometric: 1,
    samplesPerPixel: 1,
    bitsPerSample: 8,
  };
}

describe("documentFetchRefusal", () => {
  const read = document({ unread: false });

  it.each([
    ["an unread document", document({ unread: true }), HANDLE, "unread_not_opened"],
    ["one with no read flag", document({ unread: undefined }), HANDLE, "unread_not_opened"],
    ["a preview-only one", document({ unread: false, previewOnly: true }), HANDLE, "not_fetchable"],
    [
      "one awaiting a signature",
      document({ unread: false, signaturePending: true }),
      HANDLE,
      "not_fetchable",
    ],
    ["one with no handle", read, null, "not_fetchable"],
    ["one whose handle names no file", read, { organizationId: "" }, "not_fetchable"],
    [
      "a letter with no letter id",
      document({ kind: "letter", unread: false }),
      { csn: "x" },
      "not_fetchable",
    ],
    ["a read document with a handle", read, HANDLE, null],
    [
      "a read letter with its id",
      document({ kind: "letter", unread: false }),
      { letterId: "WP-24let-24x" },
      null,
    ],
  ])("refuses %s as %s", (_label, item, handle, expected) => {
    expect(documentFetchRefusal(item, handle)).toBe(expected);
  });
});

describe("judgeContent", () => {
  it("decides the kind from the bytes, never from the type the portal sent", async () => {
    const tiff = await writeTiff([tiffPage(4, 4)]);
    const asPdf = await judgeContent(
      { form: "bytes", bytes: tiff, contentType: "application/pdf" },
      "document",
      "PDF",
    );
    expect(asPdf).toMatchObject({ kind: "tiff" });
  });

  it("refuses bytes that are no document, and a web page where a file belongs", async () => {
    const junk = new TextEncoder().encode("not a document");
    expect(
      await judgeContent(
        { form: "bytes", bytes: junk, contentType: "image/tiff" },
        "document",
        "TIF",
      ),
    ).toStrictEqual({ code: "document_unsupported_format" });
    const page = new TextEncoder().encode("<html><body>error</body></html>");
    expect(
      await judgeContent({ form: "bytes", bytes: page, contentType: "" }, "document", "PDF"),
    ).toStrictEqual({ code: "document_unsupported_format" });
    expect(
      await judgeContent({ form: "bytes", bytes: page, contentType: "" }, "document", "HTML"),
    ).toMatchObject({ kind: "html" });
    expect(
      await judgeContent(
        { form: "text", text: "<p>x</p>", contentType: "text/html" },
        "document",
        "PDF",
      ),
    ).toStrictEqual({ code: "document_unavailable" });
    expect(
      await judgeContent({ form: "text", text: "", contentType: "text/html" }, "letter"),
    ).toStrictEqual({ code: "document_unavailable" });
  });
});

describe("fetchFailureCode", () => {
  it.each([
    [new AppError("portal_session_expired", "x"), "portal_session_expired"],
    [new AppError("portal_2fa_required", "x"), "portal_session_expired"],
    [new AppError("portal_bot_blocked", "x"), "portal_bot_blocked"],
    [new AppError("portal_unreachable", "x"), "portal_unreachable"],
    [new AppError("portal_parse_failed", "x", { reason: "handle_stale" }), "handle_stale"],
    [
      new AppError("portal_parse_failed", "x", { reason: "document_unavailable" }),
      "document_unavailable",
    ],
    [new AppError("portal_parse_failed", "x"), "document_unavailable"],
    [new AppError("conflict", "x"), "portal_not_signed_in"],
    [new Error("anything"), "internal"],
  ])("maps %s to %s", (error, code) => {
    expect(fetchFailureCode(error)).toBe(code);
  });
});

describe("get_portal_document_content", () => {
  it("says get_portal_documents' fetchable exactly when it would fetch", async () => {
    const read = document({ unread: false });
    const unread = document({ identity: "doc:example#2", unread: true });
    const handleless = document({ identity: "doc:example#3", unread: false });
    const state = worldWith({
      portalDocuments: new Map([
        [
          HEALTH_SYSTEM_A,
          [record("doc-1", read), record("doc-2", unread), record("doc-3", handleless)],
        ],
      ]),
      documentHandles: new Map([
        [
          HEALTH_SYSTEM_A,
          new Map([
            ["doc-1", HANDLE],
            ["doc-2", HANDLE],
          ]),
        ],
      ]),
    });
    const client = await connectTools(fakeDeps(state));
    const listed = await callTool(client, "get_portal_documents");
    const fetchable = new Map(listed.items.map((item) => [item.id, item.fetchable]));
    expect(Object.fromEntries(fetchable)).toStrictEqual({
      "doc-1": true,
      "doc-2": false,
      "doc-3": false,
    });
    for (const id of ["doc-2", "doc-3"]) {
      const answer = await callTool(client, TOOL, { id });
      expect(answer.items[0]).toMatchObject({ status: "not_fetched" });
    }
    expect(state.documentFetches).toHaveLength(0);
  });

  it("asks the fetch with the stored handle, and renders a stored TIFF page as an image", async () => {
    const tiff = await writeTiff([tiffPage(30, 20), tiffPage(10, 40)]);
    const state = worldWith({
      documentFetch: (): PortalDocumentFetchResult => ({
        status: "stored",
        bytes: tiff,
        kind: "tiff",
        fetchedAt: NOW - 60,
        servedFrom: "store",
      }),
    });

    const answer = await ask(state, { id: "doc-1", page: 2 });

    expect(state.documentFetches).toStrictEqual([
      {
        healthSystemId: HEALTH_SYSTEM_A,
        documentKey: "doc-1",
        kind: "document",
        handle: HANDLE,
        refuseFetch: undefined,
      },
    ]);
    expect(answer.items[0]).toMatchObject({
      status: "stored",
      servedFrom: "store",
      detectedType: "image/tiff",
      size: tiff.length,
      pageCount: 2,
      page: 2,
      width: 10,
      height: 40,
      rendered: "png",
    });
  });

  it("never lets the fetch reach a portal that is not signed in", async () => {
    const signedOut = fakeState().healthSystems.map((healthSystem) => ({
      ...healthSystem,
      portal:
        healthSystem.portal === null ? null : { ...healthSystem.portal, state: "none" as const },
    }));
    const state = worldWith({
      healthSystems: signedOut,
      documentFetch: (request) => ({ status: "not_fetched", code: request.refuseFetch ?? "x" }),
    });

    const answer = await ask(state, { id: "doc-1" });

    expect(state.documentFetches[0]?.refuseFetch).toBe("portal_not_signed_in");
    expect(answer.items[0]).toMatchObject({
      status: "not_fetched",
      code: "portal_not_signed_in",
    });
    expect(answer.warnings).toContain("portal_not_signed_in");
  });

  it("answers a remembered failure with its code, its note and when to ask again", async () => {
    const state = worldWith({
      documentFetch: () => ({
        status: "failed",
        code: "handle_stale",
        retryAfter: NOW + 300,
        remembered: true,
      }),
    });

    const answer = await ask(state, { id: "doc-1", maxEdge: 200 });

    expect(answer.items[0]).toMatchObject({
      status: "failed",
      code: "handle_stale",
      retryAfter: new Date((NOW + 300) * 1000).toISOString(),
    });
    expect(String(answer.items[0]?.note)).toContain("next hourly portal pass");
    expect(answer.warnings).toContain("handle_stale");
    expect(answer.warnings).toContain("argument_ignored:maxEdge");
  });

  it("asks which health system when an id names documents in two", async () => {
    const twice = [record("doc-1", document({ unread: false }))];
    const state = worldWith({
      portalDocuments: new Map([
        [HEALTH_SYSTEM_A, twice],
        [HEALTH_SYSTEM_B, twice],
      ]),
      documentHandles: new Map([
        [HEALTH_SYSTEM_A, new Map([["doc-1", HANDLE]])],
        [HEALTH_SYSTEM_B, new Map([["doc-1", HANDLE]])],
      ]),
    });

    const answer = await ask(state, { id: "doc-1" });
    expect(answer.error).toBe("invalid_health_system");
    expect(state.documentFetches).toHaveLength(0);

    const chosen = await ask(state, { id: "doc-1", healthSystems: [HEALTH_SYSTEM_B] });
    expect(chosen.items[0]).toMatchObject({ healthSystemId: HEALTH_SYSTEM_B });
  });

  it("is not_found, with no fetch, wherever get_portal_documents would not serve it", async () => {
    for (const denied of [
      buildRules([{ rule_type: "resource", target: "DocumentReference" }]),
      buildRules([{ rule_type: "tool", target: "get_portal_documents" }]),
      buildRules([{ rule_type: "health_system", target: HEALTH_SYSTEM_A }]),
    ]) {
      const state = worldWith({ rules: denied });
      const answer = await ask(state, { id: "doc-1" });
      expect(answer.error).toBe("not_found");
      expect(state.documentFetches).toHaveLength(0);
    }
    const toolDenied = worldWith({ rules: buildRules([{ rule_type: "tool", target: TOOL }]) });
    const refused = await ask(toolDenied, { id: "doc-1" });
    expect(refused.error).toBe("policy_denied");
    expect(toolDenied.documentFetches).toHaveLength(0);
  });

  it("says nothing a refusal code would reveal of a field the rules withhold", async () => {
    const unread = record("doc-1", document({ unread: true, fileExtension: "TIF" }));
    const plain = worldWith({ portalDocuments: new Map([[HEALTH_SYSTEM_A, [unread]]]) });
    const told = await ask(plain, { id: "doc-1" });
    expect(told.items[0]).toMatchObject({ code: "unread_not_opened" });

    const hidden = worldWith({
      portalDocuments: new Map([[HEALTH_SYSTEM_A, [unread]]]),
      rules: buildRules([{ rule_type: "field", target: "DocumentReference.unread" }]),
    });
    const quiet = await ask(hidden, { id: "doc-1" });
    expect(quiet.items[0]).toMatchObject({
      status: "not_fetched",
      code: "not_fetchable",
      note: "Not fetched.",
    });
    expect(quiet.items[0]).not.toHaveProperty("unread");
    expect(quiet.warnings).not.toContain("unread_not_opened");
    expect(hidden.documentFetches).toHaveLength(0);

    const preview = record("doc-1", document({ unread: false, previewOnly: true }));
    const fetchableHidden = worldWith({
      portalDocuments: new Map([[HEALTH_SYSTEM_A, [preview]]]),
      rules: buildRules([{ rule_type: "field", target: "DocumentReference.previewOnly" }]),
    });
    const neutral = await ask(fetchableHidden, { id: "doc-1" });
    expect(neutral.items[0]).toMatchObject({ code: "not_fetchable", note: "Not fetched." });
    expect(fetchableHidden.documentFetches).toHaveLength(0);
  });

  it("withholds the fetch when the rules hide the only content the document holds", async () => {
    const state = worldWith({
      rules: buildRules([{ rule_type: "field", target: "DocumentReference.image" }]),
      documentFetch: (request) => ({ status: "not_fetched", code: request.refuseFetch ?? "x" }),
    });

    const answer = await ask(state, { id: "doc-1" });

    expect(state.documentFetches[0]?.refuseFetch).toBe("content_withheld");
    expect(answer.items[0]).toMatchObject({ status: "not_fetched", code: "content_withheld" });
  });
});

describe("the rule builder's preview of get_portal_document_content", () => {
  it("samples the first fetchable document from storage only: it never reaches the portal", async () => {
    const state = worldWith({
      documentFetch: (request) => ({ status: "not_fetched", code: request.refuseFetch ?? "x" }),
    });
    const deps = fakeDeps(state);

    const structure = await sampleStructure(deps, TOOL);
    const preview = await previewDraft(deps, [], {
      tool: TOOL,
      field: {
        tool: TOOL,
        resourceType: null,
        healthSystemId: null,
        effect: "hide",
        paths: ["title"],
      },
    });

    expect(structure?.items).toBe(1);
    expect(preview.tools[0]).toMatchObject({ tool: TOOL, affected: 1 });
    expect(state.documentFetches.length).toBeGreaterThan(0);
    for (const request of state.documentFetches) {
      expect(request.refuseFetch).toBe("preview_never_fetches");
    }
    expect(state.audits).toStrictEqual([]);
  });
});
