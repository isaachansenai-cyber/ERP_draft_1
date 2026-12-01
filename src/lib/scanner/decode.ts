// Code 128 decoding with @zxing/library (ADR 0052). Loaded only when the camera
// opens (see frameDecoder.ts), so it never weighs on normal page loads.
import {
  BinaryBitmap,
  BitArray,
  ChecksumException,
  Code128Reader,
  DecodeHintType,
  FormatException,
  HybridBinarizer,
  NotFoundException,
  RGBLuminanceSource,
} from '@zxing/library';

/** RGBA pixels (canvas ImageData) to 8-bit luminance, one byte per pixel. */
export function rgbaToLuminance(rgba: Uint8ClampedArray, width: number, height: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height);
  for (let i = 0, p = 0; i < out.length; i++, p += 4) {
    out[i] = (rgba[p]! * 299 + rgba[p + 1]! * 587 + rgba[p + 2]! * 114) / 1000;
  }
  return out;
}

const reader = new Code128Reader();
const hints = new Map<DecodeHintType, unknown>([[DecodeHintType.TRY_HARDER, true]]);

/** Pixels either side used by localBinarize: a few bar units for a label held 25-30 cm away in the guide box. */
const LOCAL_RADIUS = 12;
/** Below this local contrast a pixel is treated as background, not as a bar edge. */
const MIN_LOCAL_CONTRAST = 60;

/**
 * Black-and-white version of the image where each pixel is compared with the
 * midpoint of the darkest and lightest pixels around it on its row. Camera
 * blur turns narrow bars grey; zxing's own thresholds then miss them, while a
 * local midpoint still finds every bar edge (ADR 0052, tests/unit/scanner.test.ts).
 */
export function localBinarize(luminance: Uint8ClampedArray, width: number, height: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(luminance.length);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      let min = 255;
      let max = 0;
      const from = Math.max(0, x - LOCAL_RADIUS);
      const to = Math.min(width - 1, x + LOCAL_RADIUS);
      for (let i = row + from; i <= row + to; i++) {
        const v = luminance[i]!;
        if (v < min) min = v;
        if (v > max) max = v;
      }
      out[row + x] = max - min < MIN_LOCAL_CONTRAST || luminance[row + x]! >= (min + max) / 2 ? 255 : 0;
    }
  }
  return out;
}

/** Rows averaged on each side by smoothVertically. */
const SMOOTH_RADIUS = 2;

/**
 * Averages each pixel with the rows just above and below it. Bars run up and
 * down, so this removes sensor grain (dim light) without blurring any bar edge;
 * without it, grain is read as extra bars once the image is binarized.
 */
export function smoothVertically(luminance: Uint8ClampedArray, width: number, height: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(luminance.length);
  for (let y = 0; y < height; y++) {
    const from = Math.max(0, y - SMOOTH_RADIUS);
    const to = Math.min(height - 1, y + SMOOTH_RADIUS);
    const n = to - from + 1;
    for (let x = 0; x < width; x++) {
      let sum = 0;
      for (let r = from; r <= to; r++) sum += luminance[r * width + x]!;
      out[y * width + x] = sum / n;
    }
  }
  return out;
}

/**
 * Black-and-white version with one threshold per row: halfway between the row's
 * darker and lighter values (5th and 95th percentile). Keeps the width of
 * slightly blurred bars better than localBinarize, which helps the edge pass.
 */
export function rowBinarize(luminance: Uint8ClampedArray, width: number, height: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(luminance.length);
  const counts = new Uint32Array(256);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    counts.fill(0);
    for (let x = 0; x < width; x++) counts[luminance[row + x]!]!++;
    let seen = 0;
    let low = 0;
    let high = 255;
    for (let v = 0; v < 256; v++) {
      seen += counts[v]!;
      if (seen <= width * 0.05) low = v;
      if (seen < width * 0.95) high = v + 1;
    }
    const threshold = (low + high) / 2;
    const flat = high - low < MIN_LOCAL_CONTRAST;
    for (let x = 0; x < width; x++) out[row + x] = flat || luminance[row + x]! >= threshold ? 255 : 0;
  }
  return out;
}

/** A decoded barcode and where its centre was found, in image pixels. */
export interface Read {
  text: string;
  x: number;
  y: number;
}

function isZxingMiss(e: unknown): boolean {
  return e instanceof NotFoundException || e instanceof ChecksumException || e instanceof FormatException;
}

function tryDecode(luminance: Uint8ClampedArray, width: number, height: number): Read | null {
  try {
    const bitmap = new BinaryBitmap(new HybridBinarizer(new RGBLuminanceSource(luminance, width, height)));
    const result = reader.decode(bitmap, hints);
    const points = result.getResultPoints() ?? [];
    const x = points.length ? points.reduce((s, p) => s + p.getX(), 0) / points.length : width / 2;
    const y = points.length ? points.reduce((s, p) => s + p.getY(), 0) / points.length : height / 2;
    return { text: result.getText(), x, y };
  } catch (e) {
    if (isZxingMiss(e)) return null;
    throw e;
  }
}

/** Dark runs [start, end) along one row of a black (0) / white (255) image. */
function darkRuns(bin: Uint8ClampedArray, width: number, y: number): Array<[number, number]> {
  const runs: Array<[number, number]> = [];
  const row = y * width;
  let start = -1;
  for (let x = 0; x <= width; x++) {
    const dark = x < width && bin[row + x] === 0;
    if (dark && start < 0) start = x;
    else if (!dark && start >= 0) {
      runs.push([start, x]);
      start = -1;
    }
  }
  return runs;
}

/** Rows to try in the edge pass: the ones crossing the most bars (a barcode has at least 20). */
const MIN_BARS = 20;
const EDGE_ROWS = 6;
/** How many dark runs at each end of a barcode may be a border line rather than a bar. */
const EDGE_CUTS = 3;
/**
 * Inside a Code 128 barcode bars are at most 4 bar widths apart. A wider gap
 * (in narrowest-bar widths) separates the barcode from a neighbouring label.
 */
const CLUSTER_GAP = 6;

/** Groups of dark runs that are close enough to belong to one barcode. */
function barClusters(runs: Array<[number, number]>): Array<Array<[number, number]>> {
  const widths = runs.map(([a, b]) => b - a).sort((a, b) => a - b);
  const narrow = Math.max(1, widths[Math.floor(widths.length * 0.2)]!);
  const clusters: Array<Array<[number, number]>> = [];
  let current: Array<[number, number]> = [];
  for (const run of runs) {
    const last = current[current.length - 1];
    if (last && run[0] - last[1] > CLUSTER_GAP * narrow) {
      clusters.push(current);
      current = [];
    }
    current.push(run);
  }
  if (current.length) clusters.push(current);
  return clusters.filter((c) => c.length >= MIN_BARS);
}

/**
 * Reads a label whose white margin is too narrow: a card border, a cut edge or a
 * neighbouring label sits within the quiet zone Code 128 needs on each side
 * (about 10 bar widths; zxing rejects anything dark within 5.5). Each try treats
 * everything outside one group of bars, minus up to a few marks at either end,
 * as white, so a border line or the next label no longer counts. A wrong cut
 * simply fails to decode, and the check digit keeps a cut from producing a wrong
 * code (ADR 0053).
 */
export function decodeIgnoringEdges(bin: Uint8ClampedArray, width: number, height: number): Read | null {
  const step = Math.max(1, Math.floor(height / 48));
  const rows: Array<{ y: number; runs: Array<[number, number]> }> = [];
  for (let y = 0; y < height; y += step) {
    const runs = darkRuns(bin, width, y);
    if (runs.length >= MIN_BARS) rows.push({ y, runs });
  }
  rows.sort((a, b) => b.runs.length - a.runs.length);
  for (const { y, runs } of rows.slice(0, EDGE_ROWS)) {
    for (const cluster of barClusters(runs)) {
      // Cut just before a dark run (keeps it) or just after one (drops it).
      const lefts = [cluster[0]![0], ...cluster.slice(0, EDGE_CUTS).map((r) => r[1])];
      const rights = [cluster[cluster.length - 1]![1], ...cluster.slice(-EDGE_CUTS).map((r) => r[0])];
      for (const left of lefts) {
        for (const right of rights) {
          if (right - left < MIN_BARS * 2) continue;
          const bits = new BitArray(width);
          for (const [a, b] of cluster) {
            for (let x = Math.max(a, left); x < Math.min(b, right); x++) bits.set(x);
          }
          try {
            const result = reader.decodeRow(y, bits, hints);
            const points = result.getResultPoints() ?? [];
            const x = points.length ? points.reduce((s, p) => s + p.getX(), 0) / points.length : (left + right) / 2;
            return { text: result.getText(), x, y };
          } catch (e) {
            if (!isZxingMiss(e)) throw e;
          }
        }
      }
    }
  }
  return null;
}

/**
 * Finds one Code 128 barcode in a grayscale image and where it is. Tries the image
 * as it is, then a de-grained, locally binarized version, then black-and-white
 * versions with marks next to the bars ignored (labels printed with too small a
 * margin).
 * Code 128's check digit keeps every attempt from returning a wrong code.
 */
export function decodeLuminanceAt(luminance: Uint8ClampedArray, width: number, height: number): Read | null {
  const direct = tryDecode(luminance, width, height);
  if (direct) return direct;
  const smooth = smoothVertically(luminance, width, height);
  const bin = localBinarize(smooth, width, height);
  return (
    tryDecode(bin, width, height) ??
    decodeIgnoringEdges(bin, width, height) ??
    decodeIgnoringEdges(rowBinarize(smooth, width, height), width, height)
  );
}

/** Decodes one Code 128 barcode from a grayscale image, or returns null when none is readable. */
export function decodeLuminance(luminance: Uint8ClampedArray, width: number, height: number): string | null {
  return decodeLuminanceAt(luminance, width, height)?.text ?? null;
}

/** Copies a rectangle out of a grayscale image (the guide-box area of a camera frame). */
export function cropLuminance(
  luminance: Uint8ClampedArray,
  width: number,
  region: { x: number; y: number; width: number; height: number },
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(region.width * region.height);
  for (let row = 0; row < region.height; row++) {
    const from = (region.y + row) * width + region.x;
    out.set(luminance.subarray(from, from + region.width), row * region.width);
  }
  return out;
}
