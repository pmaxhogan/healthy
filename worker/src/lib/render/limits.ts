/**
The one option bound a caller can see: how large a rendered TIFF page may be
asked for. Its own tiny module so an MCP tool can state the bounds in its
argument schema without importing the decoder (the render library is only ever
reached through a dynamic import; see `worker/src/mcp/render-lazy.ts`).
*/

/** Longest side of a rendered page, in pixels, when the caller does not say. */
export const DEFAULT_MAX_EDGE = 1600;
/** The smallest `maxEdge` accepted. */
export const MIN_EDGE = 16;
/** The largest `maxEdge` accepted. */
export const MAX_EDGE = 8192;
