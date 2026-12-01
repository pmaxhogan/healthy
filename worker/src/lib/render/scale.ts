/**
Area-average resampling, one source row at a time.

Every destination pixel is the exact coverage-weighted mean of the source area
it spans, so a scanned page shrunk to fit stays legible (a nearest-neighbour
shrink drops thin strokes, a bilinear one skips rows). The rows are pushed in
order and never held: the scaler keeps one horizontally-resampled row and the
one destination row still being summed, so decoding a page costs the decoded
strip plus a few destination rows, not a second copy of the page.

Works in both directions per axis (a fax scan stored at 204 x 98 dpi is
stretched vertically to restore its aspect while still shrinking to fit), which
is why the vertical pass distributes one source row over every destination row
it overlaps instead of assuming a shrink.
*/

export interface ScaledImage {
  width: number;
  height: number;
  channels: number;
  pixels: Uint8Array;
}

interface Spans {
  /** `start[d]..start[d + 1]` indexes `index` / `weight` for destination `d`. */
  start: Uint32Array;
  index: Uint32Array;
  weight: Float32Array;
}

/** For each of `dst` cells, the source cells it covers and how much of it each one is. */
function spans(src: number, dst: number): Spans {
  const ratio = src / dst;
  // Each destination cell touches at most ceil(ratio) + 1 source cells.
  const capacity = dst * (Math.ceil(ratio) + 1);
  const start = new Uint32Array(dst + 1);
  const index = new Uint32Array(capacity);
  const weight = new Float32Array(capacity);
  let used = 0;
  for (let d = 0; d < dst; d++) {
    start[d] = used;
    const from = d * ratio;
    const to = Math.min(src, (d + 1) * ratio);
    for (let s = Math.floor(from); s < Math.ceil(to) && s < src; s++) {
      const overlap = Math.min(to, s + 1) - Math.max(from, s);
      if (overlap <= 0) continue;
      index[used] = s;
      weight[used] = overlap / ratio;
      used++;
    }
  }
  start[dst] = used;
  return { start, index, weight };
}

export class AreaScaler {
  private readonly srcHeight: number;
  private readonly horizontal: Spans | null;
  private readonly rowRatio: number;
  private readonly resampled: Float32Array;
  private readonly sum: Float32Array;
  private readonly out: Uint8Array;
  private sourceRow = 0;
  /** The destination row `sum` is accumulating, or -1 when none is. */
  private open = -1;
  /** Destination rows already written; a later source row never reopens one. */
  private written = 0;
  readonly width: number;
  readonly height: number;
  readonly channels: number;

  constructor(
    srcWidth: number,
    srcHeight: number,
    width: number,
    height: number,
    channels: number,
  ) {
    this.srcHeight = srcHeight;
    this.width = width;
    this.height = height;
    this.channels = channels;
    this.horizontal = srcWidth === width ? null : spans(srcWidth, width);
    this.rowRatio = srcHeight / height;
    this.resampled = new Float32Array(width * channels);
    this.sum = new Float32Array(width * channels);
    this.out = new Uint8Array(width * height * channels);
  }

  /** The source row, averaged across to the destination width, in `resampled`. */
  private resample(row: Uint8Array): void {
    const { channels, width, resampled } = this;
    if (this.horizontal === null) {
      for (let index = 0; index < resampled.length; index++) resampled[index] = row[index] ?? 0;
      return;
    }
    const { start, index, weight } = this.horizontal;
    for (let d = 0; d < width; d++) {
      for (let c = 0; c < channels; c++) {
        let total = 0;
        for (let k = start[d] ?? 0; k < (start[d + 1] ?? 0); k++) {
          total += (weight[k] ?? 0) * (row[(index[k] ?? 0) * channels + c] ?? 0);
        }
        resampled[d * channels + c] = total;
      }
    }
  }

  /** Add the current source row's share of destination row `d`; close the row when it is complete. */
  private add(d: number): void {
    const ratio = this.rowRatio;
    const from = Math.max(d * ratio, this.sourceRow);
    const to = Math.min((d + 1) * ratio, this.sourceRow + 1);
    const share = (to - from) / ratio;
    // A sliver is float noise from a ratio that is really a whole number.
    if (share <= 1e-7 || d < this.written) return;
    if (this.open !== d) {
      this.sum.fill(0);
      this.open = d;
    }
    for (let index = 0; index < this.sum.length; index++) {
      this.sum[index] = (this.sum[index] ?? 0) + share * (this.resampled[index] ?? 0);
    }
    // The last source row that reaches this destination row closes it.
    if (to >= (d + 1) * ratio - 1e-9) this.close(d);
  }

  private close(d: number): void {
    const base = d * this.width * this.channels;
    for (let index = 0; index < this.sum.length; index++) {
      this.out[base + index] = Math.min(255, Math.max(0, Math.round(this.sum[index] ?? 0)));
    }
    this.open = -1;
    this.written = d + 1;
  }

  /** Feed the next source row (`srcWidth * channels` bytes), top to bottom. */
  push(row: Uint8Array): void {
    if (this.sourceRow >= this.srcHeight) throw new RangeError("more rows than the image has");
    this.resample(row);
    // Every destination row this source row overlaps, in order.
    const ratio = this.rowRatio;
    const first = Math.floor(this.sourceRow / ratio);
    const last = Math.min(this.height, Math.ceil((this.sourceRow + 1) / ratio)) - 1;
    for (let d = first; d <= last; d++) this.add(d);
    this.sourceRow++;
  }

  /** The finished image; every source row must have been pushed. */
  finish(): ScaledImage {
    if (this.sourceRow !== this.srcHeight) throw new RangeError("fewer rows than the image has");
    return {
      width: this.width,
      height: this.height,
      channels: this.channels,
      pixels: this.out,
    };
  }
}
