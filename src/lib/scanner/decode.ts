// Code 128 decoding with @zxing/library (ADR 0052). Loaded only when the camera
// opens (see frameDecoder.ts), so it never weighs on normal page loads.
import {
  BinaryBitmap,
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

/** Pixels either side used by localBinarize: a few bar units for a label held about 20 cm away in the guide box. */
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

function tryDecode(luminance: Uint8ClampedArray, width: number, height: number): string | null {
  try {
    const bitmap = new BinaryBitmap(new HybridBinarizer(new RGBLuminanceSource(luminance, width, height)));
    return reader.decode(bitmap, hints).getText();
  } catch (e) {
    if (e instanceof NotFoundException || e instanceof ChecksumException || e instanceof FormatException) return null;
    throw e;
  }
}

/**
 * Decodes one Code 128 barcode from a grayscale image, or returns null when none
 * is readable. Tries the image as it is, then its locally binarized version.
 * Code 128's check digit keeps either attempt from returning a wrong code.
 */
export function decodeLuminance(luminance: Uint8ClampedArray, width: number, height: number): string | null {
  return tryDecode(luminance, width, height) ?? tryDecode(localBinarize(luminance, width, height), width, height);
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
