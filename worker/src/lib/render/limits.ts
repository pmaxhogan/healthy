/**
The bounds a caller can see: how large a rendered TIFF page may be asked for, and
how much memory the rendering may use for it. Its own tiny module so an MCP tool
can state the bounds in its argument schema without importing the decoder (the
render library is only ever reached through a dynamic import; see
`worker/src/mcp/render-lazy.ts`).

The Worker's isolate is about 128 MB and serves every MCP call, so the rendering
works inside a budget measured in its peak extra memory, not in what a file
declares. The pieces, for the worst input these bounds admit: one decoded strip
(at most `MAX_STRIP_BYTES`, an uncompressed strip is read in place and costs
nothing), the scaled page (at most `MAX_OUTPUT_BYTES`), and the compressed PNG on
its way out (never more than the page). Measured, that stays under about 64 MB
(see docs/mcp.md).
*/

/** Longest side of a rendered page, in pixels, when the caller does not say. */
export const DEFAULT_MAX_EDGE = 1600;
/** The smallest `maxEdge` accepted. */
export const MIN_EDGE = 16;
/**
The largest `maxEdge` accepted: a larger request is refused as an invalid argument.
Past about 1568 px a model downsamples a page anyway, so nothing legible is lost.
*/
export const MAX_EDGE = 2048;
/**
The most a rendered page may take in memory, in bytes (`width * height * channels`
of the scaled page). A page that would take more is made smaller to fit, never
refused: `maxEdge` is an upper bound, and the answer says the size it came out at.
A colour letter page at the default `maxEdge` is 5.9 MB and fits; at 2048 it would be
9.7 MB and comes out about 1370 x 1770 instead.
*/
export const MAX_OUTPUT_BYTES = 6 * 1024 * 1024;
