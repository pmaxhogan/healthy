import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { renderTiffPage, tiffPageCount } from "../../../../src/lib/render/index.ts";
import { AreaScaler } from "../../../../src/lib/render/scale.ts";

import { FIXTURES } from "./fixture-specs.ts";
import { decodePng } from "./png-reader.ts";

import type { RenderFixture } from "./fixture-specs.ts";

const here = path.dirname(new URL(import.meta.url).pathname);

function load(id: string): Uint8Array {
  return new Uint8Array(readFileSync(path.join(here, "../../../fixtures/render", `${id}.tif`)));
}

/**
The gray or RGB bytes the decoder must produce for a fixture, at the size it came out
at: a page wider than the largest page that can be asked for (a few fixtures are 2700
and 3000 pixels wide, to reach CCITT's longest run codes) is brought down by the area
scaler, which has its own tests, so the comparison is still against every source pixel.
*/
function expectedPixels(fixture: RenderFixture, width: number, height: number): Uint8Array {
  const picture = fixture.picture();
  const full =
    fixture.kind === "bilevel" ? picture.map((black) => (black === 1 ? 0 : 255)) : picture;
  const channels = fixture.kind === "rgb" ? 3 : 1;
  const scaler = new AreaScaler(fixture.width, fixture.height, width, height, channels);
  const stride = fixture.width * channels;
  for (let y = 0; y < fixture.height; y++) scaler.push(full.subarray(y * stride, (y + 1) * stride));
  return scaler.finish().pixels;
}

describe("libtiff-written fixtures", () => {
  it.each(FIXTURES.filter((f) => f.kind !== "bilevel" || f.resolution === undefined))(
    "decodes $id to exactly the picture it was made from",
    async (fixture) => {
      const bytes = load(fixture.id);
      expect(tiffPageCount(bytes)).toBe(1);
      const rendered = await renderTiffPage(bytes, 0, { maxEdge: 2048 });
      expect(rendered).toMatchObject({ sourceWidth: fixture.width, sourceHeight: fixture.height });
      const decoded = await decodePng(rendered.png);
      expect(decoded.channels).toBe(fixture.kind === "rgb" ? 3 : 1);
      // As big as asked for, and never past what a page may be asked for.
      expect(decoded.width).toBe(Math.min(fixture.width, 2048));
      expect(decoded.height).toBe(
        fixture.width > 2048 ? Math.round((fixture.height * 2048) / fixture.width) : fixture.height,
      );
      expect(decoded.pixels).toEqual(expectedPixels(fixture, decoded.width, decoded.height));
    },
  );
});

describe("libtiff-written fax fixtures at fax resolution", () => {
  it.each(["fax-g4", "fax-g3-2d"])(
    "%s: 204 x 98 dpi comes out with its pixel aspect restored",
    async (id) => {
      const rendered = await renderTiffPage(load(id), 0, { maxEdge: 2048 });
      expect(rendered).toMatchObject({
        sourceWidth: 1728,
        sourceHeight: 40,
        width: 1728,
        height: 83,
      });
      const decoded = await decodePng(rendered.png);
      expect(decoded.pixels.some((value) => value < 128)).toBe(true);
      expect(decoded.pixels.some((value) => value > 128)).toBe(true);
      // At the default size the long edge is the 1600 asked for.
      const fitted = await renderTiffPage(load(id), 0);
      expect(fitted).toMatchObject({ width: 1600, height: 77 });
    },
  );
});

describe("damaged CCITT data", () => {
  it.each(["pattern-g4", "pattern-g3-1d", "pattern-g3-2d", "runs-g4"])(
    "%s: half the strip is a typed error, never a partly decoded page",
    async (id) => {
      const bytes = Uint8Array.from(load(id));
      const view = new DataView(bytes.buffer);
      const ifd = view.getUint32(4, true);
      let count = 0;
      for (let index = 0; index < view.getUint16(ifd, true); index++) {
        const base = ifd + 2 + index * 12;
        if (view.getUint16(base, true) !== 279) continue;
        count = view.getUint32(base + 8, true);
        view.setUint32(base + 8, count >> 1, true);
      }
      expect(count).toBeGreaterThan(0);
      await expect(renderTiffPage(bytes, 0)).rejects.toMatchObject({ code: "corrupt" });
    },
  );
});
