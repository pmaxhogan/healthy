// A stub of the patient portal's document endpoints, for driving the REAL MyChart
// client (not the fake adapter in `helpers.ts`) through `get_portal_document_content`:
// the token page, the document and letter details, and the download. Every request
// is recorded, so a test can count them and see which URL a download went to.
//
// Nothing here names a real host, organisation or person: the host is the
// invented `PORTAL_ORIGIN`, every token and id is made up.

import { PORTAL_MOUNT, PORTAL_ORIGIN } from "./helpers.ts";

/** One request the stub saw: its method and path (no query, no host). */
interface StubRequest {
  method: string;
  path: string;
}

/** What each endpoint answers; a test reassigns any of them. */
export interface DocumentPortalStub {
  fetchImpl: typeof fetch;
  requests: StubRequest[];
  /** The document details POST, given its parsed JSON body. */
  details: (body: Record<string, unknown>) => Response;
  /** The letter details POST, given its parsed JSON body. */
  letter: (body: Record<string, unknown>) => Response;
  /** The download GET, given its full URL. */
  download: (url: URL) => Response;
}

/** The path the details' `downloadUrl` names, relative to the mount. */
const DOWNLOAD_PATH = "/Documents/ViewDocument/DownloadOrStream";

/** Where that download must land: under the mount, never at the origin root. */
export const MOUNTED_DOWNLOAD_PATH = `${PORTAL_MOUNT.replace(/\/$/u, "")}${DOWNLOAD_PATH}`;

/** A page carrying the antiforgery token the details POSTs need. */
const TOKEN_PAGE =
  '<html><body><form><input name="__RequestVerificationToken" type="hidden" ' +
  'value="invented-token"></form></body></html>';

/** What a dead session's bounce looks like: the login form. */
export const LOGIN_PAGE =
  '<html><body><form action="/MyChart/Authentication/Login/DoLogin">' +
  '<input name="LoginIdentifier"></form></body></html>';

export function json(value: unknown, status = 200): Response {
  return Response.json(value, {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export function html(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });
}

export function file(bytes: Uint8Array, contentType: string): Response {
  return new Response(bytes, { status: 200, headers: { "content-type": contentType } });
}

/** The details answer for a file: a mount-relative download URL, as the portal sends it. */
export function detailsFor(extension: string): Response {
  return json({
    dcsId: "invented",
    displayName: "Invented",
    downloadUrl: `${DOWNLOAD_PATH}?dcsid=invented&displayName=Invented&dcsExt=${extension}`,
    previewUrl: "",
    mimeType: "application/octet-stream",
  });
}

export function documentPortalStub(): DocumentPortalStub {
  const stub: DocumentPortalStub = {
    requests: [],
    details: () => detailsFor("TIF"),
    letter: () => json({ bodyHTML: "<p>Invented letter body.</p>" }),
    download: () => html("not found", 404),
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      stub.requests.push({ method: request.method, path: url.pathname });
      const route = `${request.method} ${url.pathname.toLowerCase()}`;
      const body = async (): Promise<Record<string, unknown>> => {
        const parsed: unknown = await request.json();
        return parsed as Record<string, unknown>;
      };
      const routes = new Map<string, () => Promise<Response> | Response>([
        ["GET /mychart/visits/visitslist", () => html(TOKEN_PAGE)],
        [
          "POST /mychart/api/documents/viewer/getdocumentdetails",
          async () => stub.details(await body()),
        ],
        ["POST /mychart/api/letters/getletterdetails", async () => stub.letter(await body())],
        [`GET ${MOUNTED_DOWNLOAD_PATH.toLowerCase()}`, () => stub.download(url)],
      ]);
      const answer = url.origin === PORTAL_ORIGIN ? routes.get(route) : undefined;
      return answer === undefined ? html("<html><body>Not found</body></html>", 404) : answer();
    },
  };
  return stub;
}
