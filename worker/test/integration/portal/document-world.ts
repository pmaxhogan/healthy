// The world `get_portal_document_content`'s workerd tests run in: one health system
// with a signed-in (stub) portal, documents stored the way the hourly pass stores
// them, and an MCP client whose tool deps reach the stub portal through the REAL
// MyChart client. Shared by the TIFF/HTML suite (`mcp/`) and the PDF suite (`pdf/`),
// which run in different vitest projects.
//
// Every value is invented: the host, the tokens, the titles.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { env } from "cloudflare:test";

import { makeCtx } from "../../../src/db/client.ts";
import { makeRepos } from "../../../src/db/index.ts";
import { makeToolDeps } from "../../../src/mcp/deps-d1.ts";
import { registerTools } from "../../../src/mcp/tools/index.ts";
import { resetDb } from "../db/helpers.ts";

import { documentPortalStub } from "./document-stub.ts";
import { seedPortalAccount } from "./helpers.ts";

import type { Repos } from "../../../src/db/index.ts";
import type { PortalDocument, PortalDocumentsLoad } from "../../../src/ehr/mychart/index.ts";
import type { Env } from "../../../src/env.ts";
import type { DocumentPortalStub } from "./document-stub.ts";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

/** 2026-06-01T00:00:00Z, moved by `advance`. */
const START = 1_780_272_000;

/** A key for this isolate: nothing may commit one, not even a throwaway. */
function randomDataKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCodePoint(...bytes));
}

const TEST_ENV = { ...env, DATA_KEY: randomDataKey() } as unknown as Env;

export interface DocumentWorld {
  healthSystemId: string;
  stub: DocumentPortalStub;
  client: Client;
  repos: () => Repos;
  /** Move the clock every repo and tool reads. */
  advance: (seconds: number) => void;
}

/** One tool answer, parsed. */
export interface Answer {
  text: string;
  isError: boolean;
  items: Record<string, unknown>[];
  warnings: string[];
  error?: string;
  /** The image content blocks beside the JSON. */
  images: { data: string; mimeType: string }[];
}

export async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Answer> {
  const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
  const first = result.content[0];
  const text = first?.type === "text" ? first.text : "";
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // A schema complaint, not this server's envelope.
  }
  const images: { data: string; mimeType: string }[] = [];
  for (const block of result.content) {
    if (block.type === "image") images.push({ data: block.data, mimeType: block.mimeType });
  }
  return {
    text,
    isError: result.isError === true,
    items: (parsed.items ?? []) as Record<string, unknown>[],
    warnings: (parsed.warnings ?? []) as string[],
    images,
    ...(typeof parsed.error === "string" && { error: parsed.error }),
  };
}

/** A My Documents entry the portal marks read, with a handle. */
export function myDocument(
  identity: string,
  extension: string,
  overrides: Partial<PortalDocument> = {},
): PortalDocument {
  return {
    identity,
    kind: "document",
    title: `Invented ${extension} paperwork`,
    docType: "Invented Form Type",
    date: "2026-05-02",
    unread: false,
    fileExtension: extension,
    external: false,
    handle: {
      dcsId: `WP-24${identity}-24x`,
      docId: `WP-24doc-${identity}-24x`,
      fileExtension: extension,
      organizationId: "",
    },
    ...overrides,
  };
}

/** Store `items` as one complete read of the documents page, as the hourly pass does. */
export async function seedDocuments(
  repos: Repos,
  healthSystemId: string,
  items: PortalDocument[],
  results: PortalDocumentsLoad["results"] = [],
): Promise<void> {
  const load: PortalDocumentsLoad = {
    items,
    complete: true,
    gaps: [],
    requests: 1,
    partComplete: { letter: true, document: true, result_scan: true },
    results,
  };
  const planned = await repos.portalPages.planDocuments(healthSystemId, load);
  await repos.portalPages.commit([
    ...planned.groups.map((group) => group.statements),
    planned.tracking,
  ]);
}

/** The id `get_portal_documents` gives the stored document of this identity. */
export async function idOf(
  repos: Repos,
  healthSystemId: string,
  identity: string,
): Promise<string> {
  const stored = await repos.portalPages.listDocuments(healthSystemId);
  const found = stored.find((entry) => entry.payload.identity === identity);
  if (found === undefined) throw new Error(`no stored document ${identity}`);
  return found.key;
}

/** A fresh database, a signed-in stub portal, and a client. */
export async function documentWorld(options: { signedIn?: boolean } = {}): Promise<DocumentWorld> {
  await resetDb();
  let now = START;
  const clock = (): number => now;
  const repos = (): Repos => makeRepos(makeCtx(env.DB, TEST_ENV, { now: clock }));
  const created = await repos().healthSystems.create({
    vendor: "epic",
    displayName: "Example Health",
    fhirBaseUrl: "https://a.fhir.example.test/R4",
    environment: "sandbox",
  });
  await seedPortalAccount(makeCtx(env.DB, TEST_ENV, { now: clock }), created.id, {
    active: options.signedIn !== false,
  });
  const stub = documentPortalStub();
  const server = new McpServer({ name: "Healthy", version: "test" });
  registerTools(
    server,
    makeToolDeps({
      env: TEST_ENV,
      caller: { clientId: "client-int", grantId: "grant-int" },
      now: clock,
      portalDeps: { fetchImpl: stub.fetchImpl },
    }),
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "test" });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return {
    healthSystemId: created.id,
    stub,
    client,
    repos,
    advance: (seconds) => {
      now += seconds;
    },
  };
}
