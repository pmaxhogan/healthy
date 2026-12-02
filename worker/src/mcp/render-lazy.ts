/**
The one door to the document render library from an MCP tool.

`worker/src/lib/render/` carries a TIFF decoder, a PNG writer and (behind its own
dynamic import) a PDF reader of several megabytes. A tool that may need it loads
it here, on the call that does, so the Worker's start-up and every request that
never touches a PDF or a TIFF do not pay to evaluate it. Nothing under
`worker/src/mcp/` may import `lib/render/index.ts` statically; `limits.ts` and
`errors.ts` are small enough to be imported by name.
*/

/** The render library, evaluated on first use and cached by the runtime after that. */
export async function loadRender() {
  return import("../lib/render/index.ts");
}

export type RenderModule = Awaited<ReturnType<typeof loadRender>>;
