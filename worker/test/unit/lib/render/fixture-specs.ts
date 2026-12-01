/**
The checked-in TIFF fixtures under `test/fixtures/render/`, and the pictures
they must decode to.

Each fixture is a few hundred bytes to a few KB written by libtiff's `tiffcp`
(the reference encoder, so the decoder is checked against an implementation it
shares no code with) from a synthetic picture drawn here. The pictures are
patterns, never content. `scripts/make-render-fixtures.ts` regenerates the
files; the tests recompute each picture from this module and compare it with
what the decoder makes of the file.
*/

import { bilevelPattern, grayPattern, rgbPattern, seeded } from "./tiff-writer.ts";

interface BilevelFixture {
  kind: "bilevel";
  id: string;
  width: number;
  height: number;
  /** 0/1 per pixel, 1 = black. */
  picture: () => Uint8Array;
  /** Arguments to `tiffcp` between the source and the output file. */
  tiffcp: string[];
  /** Photometric of the SOURCE the picture is written as (libtiff keeps it through the codec). */
  photometric: 0 | 1;
  /** XResolution, YResolution in dpi. */
  resolution?: [number, number];
  /** `tiffcp` cannot write CCITT RLE (compression 2); Pillow's libtiff can. */
  tool?: "pillow";
}

interface ByteFixture {
  kind: "gray" | "rgb";
  id: string;
  width: number;
  height: number;
  /** Interleaved 8-bit samples. */
  picture: () => Uint8Array;
  tiffcp: string[];
}

export type RenderFixture = BilevelFixture | ByteFixture;

/** Run lengths that cover every terminating code, every makeup code and the extended codes. */
function runLengths(): number[] {
  const lengths: number[] = [];
  for (let n = 0; n <= 63; n++) lengths.push(n);
  for (let n = 64; n <= 1728; n += 64) lengths.push(n, n + 1, n + 37);
  for (let n = 1792; n <= 2560; n += 64) lengths.push(n);
  return lengths;
}

/** Every run length as a white run and as a black run, over a 2700-pixel row, one row per length. */
function runsPicture(width = 2700): { picture: Uint8Array; height: number } {
  const lengths = runLengths();
  const picture = new Uint8Array(width * lengths.length);
  for (const [row, white] of lengths.entries()) {
    const black = lengths[(row * 7 + 3) % lengths.length] ?? 0;
    const start = Math.min(white, width);
    const end = Math.min(width, start + black);
    for (let x = start; x < end; x++) picture[row * width + x] = 1;
  }
  return { picture, height: lengths.length };
}

function noisePicture(): Uint8Array {
  const width = 100;
  const height = 16;
  const next = seeded(20_261_201);
  // Short runs and long runs both, so 1-D and 2-D lines each get their hard cases.
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    let x = 0;
    let color = 0;
    while (x < width) {
      const run = 1 + (next() % (next() % 3 === 0 ? 40 : 6));
      if (color === 1) out.fill(1, y * width + x, Math.min(width, x + run) + y * width);
      x += run;
      color ^= 1;
    }
  }
  return out;
}

const runs = runsPicture();

const bilevel = (
  id: string,
  width: number,
  height: number,
  picture: () => Uint8Array,
  tiffcp: string[],
  extra: Partial<Pick<BilevelFixture, "photometric" | "resolution" | "tool">> = {},
): BilevelFixture => ({
  kind: "bilevel",
  id,
  width,
  height,
  picture,
  tiffcp,
  photometric: extra.photometric ?? 0,
  ...(extra.resolution !== undefined && { resolution: extra.resolution }),
});

export const FIXTURES: RenderFixture[] = [
  bilevel("runs-g4", 2700, runs.height, () => runs.picture, ["-c", "g4"]),
  bilevel("runs-g3-1d", 2700, runs.height, () => runs.picture, ["-c", "g3:1d"]),
  bilevel("runs-g3-2d", 2700, runs.height, () => runs.picture, ["-c", "g3:2d"]),
  bilevel("runs-g3-1d-fill", 2700, runs.height, () => runs.picture, ["-c", "g3:1d:fill"]),
  bilevel("runs-g4-lsb", 2700, runs.height, () => runs.picture, ["-f", "lsb2msb", "-c", "g4"]),
  bilevel("pattern-g4", 100, 60, () => bilevelPattern(100, 60), ["-c", "g4"]),
  bilevel("pattern-g3-1d", 100, 60, () => bilevelPattern(100, 60), ["-c", "g3:1d"]),
  bilevel("pattern-g3-2d", 100, 60, () => bilevelPattern(100, 60), ["-c", "g3:2d"]),
  bilevel("pattern-g3-2d-fill", 100, 60, () => bilevelPattern(100, 60), ["-c", "g3:2d:fill"]),
  bilevel("pattern-g3-1d-lsb", 100, 60, () => bilevelPattern(100, 60), [
    "-f",
    "lsb2msb",
    "-c",
    "g3:1d",
  ]),
  bilevel("pattern-raw-lsb", 100, 60, () => bilevelPattern(100, 60), [
    "-f",
    "lsb2msb",
    "-c",
    "none",
  ]),
  bilevel("pattern-rle", 100, 60, () => bilevelPattern(100, 60), [], { tool: "pillow" }),
  bilevel("pattern-g4-blackiszero", 100, 60, () => bilevelPattern(100, 60), ["-c", "g4"], {
    photometric: 1,
  }),
  bilevel("odd-g4", 61, 40, () => bilevelPattern(61, 40), ["-c", "g4"]),
  bilevel("odd-g3-2d", 61, 40, () => bilevelPattern(61, 40), ["-c", "g3:2d"]),
  bilevel("wide-g4", 3000, 12, () => bilevelPattern(3000, 12), ["-c", "g4"]),
  bilevel("wide-g3-1d", 3000, 12, () => bilevelPattern(3000, 12), ["-c", "g3:1d"]),
  bilevel("noise-g4", 100, 16, () => noisePicture(), ["-c", "g4"]),
  bilevel("noise-g3-1d", 100, 16, () => noisePicture(), ["-c", "g3:1d"]),
  bilevel("noise-g3-2d", 100, 16, () => noisePicture(), ["-c", "g3:2d"]),
  bilevel("fax-g4", 1728, 40, () => bilevelPattern(1728, 40), ["-c", "g4"], {
    resolution: [204, 98],
  }),
  bilevel("fax-g3-2d", 1728, 40, () => bilevelPattern(1728, 40), ["-c", "g3:2d"], {
    resolution: [204, 98],
  }),
  {
    kind: "gray",
    id: "gray-lzw",
    width: 90,
    height: 50,
    picture: () => grayPattern(90, 50),
    tiffcp: ["-c", "lzw:1"],
  },
  {
    kind: "gray",
    id: "gray-lzw-predictor",
    width: 90,
    height: 50,
    picture: () => grayPattern(90, 50),
    tiffcp: ["-c", "lzw:2"],
  },
  {
    kind: "gray",
    id: "gray-zip-predictor",
    width: 90,
    height: 50,
    picture: () => grayPattern(90, 50),
    tiffcp: ["-c", "zip:2"],
  },
  {
    kind: "rgb",
    id: "rgb-lzw-predictor",
    width: 48,
    height: 24,
    picture: () => rgbPattern(48, 24),
    tiffcp: ["-c", "lzw:2"],
  },
  {
    kind: "rgb",
    id: "rgb-packbits",
    width: 48,
    height: 24,
    picture: () => rgbPattern(48, 24),
    tiffcp: ["-c", "packbits"],
  },
  {
    kind: "rgb",
    id: "rgb-zip",
    width: 48,
    height: 24,
    picture: () => rgbPattern(48, 24),
    tiffcp: ["-c", "zip"],
  },
  {
    kind: "rgb",
    id: "rgb-lzw-strips",
    width: 48,
    height: 24,
    picture: () => rgbPattern(48, 24),
    tiffcp: ["-c", "lzw:2", "-r", "7"],
  },
];
