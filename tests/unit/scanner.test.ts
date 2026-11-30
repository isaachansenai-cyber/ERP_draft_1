// Camera scanning foundation (ADR 0052): the Code 128 decoder reads the exact bar
// patterns the Labels screen prints, under scaling, blur, low contrast and noise;
// camera failures map to actionable messages; one label in view scans once.
import JsBarcode from 'jsbarcode';
import { describe, expect, it } from 'vitest';
import {
  CAMERA_PROBLEM_MESSAGES,
  cameraAvailability,
  cameraProblem,
  createRepeatGuard,
} from '../../src/lib/scanner/camera';
import { decodeLuminance, localBinarize, rgbaToLuminance } from '../../src/lib/scanner/decode';

const ALL_ITEM_IDS = [
  ...Array.from({ length: 40 }, (_, i) => `ING-${String(i + 1).padStart(3, '0')}`),
  ...Array.from({ length: 5 }, (_, i) => `FG-${String(i + 1).padStart(3, '0')}`),
  'RET-001',
  'RET-002',
];

/** The bar pattern the Labels screen prints for a code ('1' = bar, '0' = space). */
function pattern(code: string): string {
  const out: { encodings?: Array<{ data: string }> } = {};
  JsBarcode(out, code, { format: 'CODE128' });
  return out.encodings!.map((e) => e.data).join('');
}

/** Seeded pseudo-random numbers so noisy images are the same on every run. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
}

/**
 * Draws the barcode into a grayscale "camera frame": a white label on a grey
 * background, `module` pixels per bar unit (fractional = resampled like a camera),
 * optional box blur, contrast and noise.
 */
function frame(
  code: string,
  opts: {
    module?: number;
    width?: number;
    height?: number;
    dark?: number;
    light?: number;
    blur?: number;
    noise?: number;
  } = {},
) {
  const { module = 2, width = 640, height = 240, dark = 20, light = 235, blur = 0, noise = 0 } = opts;
  const bars = pattern(code);
  const img = new Float64Array(width * height).fill(128);
  const barWidth = bars.length * module;
  const x0 = Math.round((width - barWidth) / 2);
  const quiet = Math.round(12 * module);
  for (let y = height * 0.25; y < height * 0.75; y++) {
    for (let x = Math.max(0, x0 - quiet); x < Math.min(width, x0 + barWidth + quiet); x++) {
      // Like a camera sensor: each pixel averages the bar coverage over its width.
      let covered = 0;
      for (let sub = 0; sub < 8; sub++) {
        const i = Math.floor((x + (sub + 0.5) / 8 - x0) / module);
        if (i >= 0 && i < bars.length && bars[i] === '1') covered++;
      }
      img[Math.floor(y) * width + x] = dark + (light - dark) * (1 - covered / 8);
    }
  }
  // Out of focus: `blur` passes of a [1, 2, 1] smoothing kernel across the bars.
  let out = img;
  for (let pass = 0; pass < blur; pass++) {
    const next = new Float64Array(img.length);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const row = y * width;
        next[row + x] =
          (out[row + Math.max(0, x - 1)]! + 2 * out[row + x]! + out[row + Math.min(width - 1, x + 1)]!) / 4;
      }
    out = next;
  }
  const rand = rng(code.length * 7919 + Math.round(module * 100));
  const lum = new Uint8ClampedArray(width * height);
  for (let i = 0; i < lum.length; i++) lum[i] = out[i]! + (noise ? (rand() - 0.5) * 2 * noise : 0);
  return { lum, width, height };
}

const read = (f: ReturnType<typeof frame>) => decodeLuminance(f.lum, f.width, f.height);

describe('Code 128 decoding of the printed item labels', () => {
  it('reads every one of the 47 item labels', () => {
    for (const id of ALL_ITEM_IDS) expect(read(frame(id)), id).toBe(id);
  });

  it('reads labels at different distances, slightly out of focus, dim and noisy', () => {
    for (const id of ['FG-001', 'ING-006', 'RET-002']) {
      expect(read(frame(id, { module: 1 })), `${id} far`).toBe(id);
      expect(read(frame(id, { module: 3.4, width: 1000 })), `${id} near`).toBe(id);
      expect(read(frame(id, { module: 2.6, blur: 1 })), `${id} slightly blurred`).toBe(id);
      expect(read(frame(id, { module: 3, blur: 4 })), `${id} out of focus`).toBe(id);
      expect(read(frame(id, { module: 5, blur: 4, dark: 70, light: 190, noise: 15 })), `${id} close, soft, dim`).toBe(
        id,
      );
      expect(read(frame(id, { dark: 90, light: 170 })), `${id} low contrast`).toBe(id);
      expect(read(frame(id, { module: 3, noise: 25 })), `${id} noisy`).toBe(id);
    }
  });

  it('the local black-and-white pass is what rescues out-of-focus labels', () => {
    const f = frame('ING-006', { module: 3, blur: 4 });
    expect(decodeLuminance(localBinarize(f.lum, f.width, f.height), f.width, f.height)).toBe('ING-006');
    expect([...localBinarize(new Uint8ClampedArray([200, 200, 200]), 3, 1)]).toEqual([255, 255, 255]); // flat = background
  });

  it('a label too small in the frame is not read (staff are asked to fill the guide box)', () => {
    expect(read(frame('FG-001', { module: 1.5 }))).toBeNull();
  });

  it('returns null, not a guess, when there is no readable barcode', () => {
    const blank = { lum: new Uint8ClampedArray(640 * 240).fill(200), width: 640, height: 240 };
    expect(read(blank)).toBeNull();
    const rand = rng(42);
    const static_ = new Uint8ClampedArray(640 * 240).map(() => rand() * 255);
    expect(decodeLuminance(static_, 640, 240)).toBeNull();
  });

  it('converts canvas RGBA pixels to luminance', () => {
    const rgba = new Uint8ClampedArray([255, 255, 255, 255, 0, 0, 0, 255, 255, 0, 0, 255, 0, 255, 0, 255]);
    expect([...rgbaToLuminance(rgba, 4, 1)]).toEqual([255, 0, 76, 150]);
  });
});

describe('camera access', () => {
  const nav = (getUserMedia?: unknown) => ({ mediaDevices: getUserMedia ? { getUserMedia } : undefined }) as Navigator;

  it('needs a secure page and a browser that can use the camera', () => {
    expect(cameraAvailability({ isSecureContext: false, navigator: nav(() => 0) })).toBe('insecure');
    expect(cameraAvailability({ isSecureContext: true, navigator: nav() })).toBe('unsupported');
    expect(cameraAvailability({ isSecureContext: true, navigator: nav(() => 0) })).toBe('ok');
  });

  it('maps browser camera errors to problems with an actionable message', () => {
    const err = (name: string) => Object.assign(new Error(name), { name });
    expect(cameraProblem(err('NotAllowedError'))).toBe('denied');
    expect(cameraProblem(err('SecurityError'))).toBe('denied');
    expect(cameraProblem(err('NotFoundError'))).toBe('no_camera');
    expect(cameraProblem(err('OverconstrainedError'))).toBe('no_camera');
    expect(cameraProblem(err('NotReadableError'))).toBe('in_use');
    expect(cameraProblem('weird')).toBe('unknown');
    for (const message of Object.values(CAMERA_PROBLEM_MESSAGES)) expect(message.length).toBeGreaterThan(20);
    expect(CAMERA_PROBLEM_MESSAGES.denied).toMatch(/type the item code/i);
  });
});

describe('repeat guard', () => {
  it('scans a label once while it stays in view, and again after it leaves', () => {
    let t = 0;
    const guard = createRepeatGuard(1500, () => t);
    expect(guard.accept('FG-001')).toBe(true);
    for (t = 200; t <= 3000; t += 200) expect(guard.accept('FG-001')).toBe(false); // continuously in view
    t = 5000; // out of view for 2 s
    expect(guard.accept('FG-001')).toBe(true);
    expect(guard.accept('FG-002')).toBe(true); // a different label is never held back
  });

  it('hold() keeps a label that is still in view from re-scanning when scanning resumes', () => {
    let t = 0;
    const guard = createRepeatGuard(1500, () => t);
    guard.accept('FG-001');
    t = 10_000; // the confirm step was open for 10 s
    guard.hold();
    t = 10_500;
    expect(guard.accept('FG-001')).toBe(false);
  });
});
