// Labels as they were really printed before ADR 0053: only about 4 bar widths of
// white margin, then the label's border line, sometimes with the next label's
// bars beyond it. zxing alone rejects these (a mark inside the quiet zone), which
// is why phones read nothing. The decoder must read them, never return a wrong
// code, and the backup read through the picture's centre must behave.
import JsBarcode from 'jsbarcode';
import { describe, expect, it } from 'vitest';
import { decodeIgnoringEdges, decodeLuminance, decodeLuminanceAt, rowBinarize } from '../../src/lib/scanner/decode';
import { CENTRE_TOLERANCE, centreStrips, createBackupSchedule, nearCentre } from '../../src/lib/scanner/frameDecoder';

const ALL_ITEM_IDS = [
  ...Array.from({ length: 40 }, (_, i) => `ING-${String(i + 1).padStart(3, '0')}`),
  ...Array.from({ length: 5 }, (_, i) => `FG-${String(i + 1).padStart(3, '0')}`),
  'RET-001',
  'RET-002',
];

function pattern(code: string): string {
  const out: { encodings?: Array<{ data: string }> } = {};
  JsBarcode(out, code, { format: 'CODE128' });
  return out.encodings!.map((e) => e.data).join('');
}

function rng(seed: number) {
  let s = seed >>> 0;
  return () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
}

interface Print {
  /** Camera pixels per bar width (3.6 at about 25 cm on a phone). */
  module?: number;
  /** White margin around the bars, in bar widths. */
  quiet?: number;
  /** Border line just outside the margin, in bar widths (0 = none). */
  border?: number;
  /** The next label's bars 8 bar widths past the border, on both sides. */
  neighbour?: boolean;
  /** Passes of a [1, 2, 1] blur across the bars. */
  blur?: number;
  dark?: number;
  light?: number;
  /** Sensor grain, +- this much. */
  noise?: number;
  seed?: number;
}

/** The guide-box area of a phone frame showing one printed label. */
function guideArea(code: string, p: Print = {}) {
  const { module = 3.6, quiet = 4, border = 0.5, neighbour = false, blur = 0, dark = 40, light = 200 } = p;
  const { noise = 6, seed = 1 } = p;
  const width = 780;
  const height = 420;
  const bars = pattern(code);
  const rand = rng(seed * 7919 + code.length);
  const x0 = (width - bars.length * module) / 2 + (rand() - 0.5) * 20;
  const barTop = height / 2 - 12 * module;
  const barBottom = height / 2 + 12 * module;
  const paperL = x0 - quiet * module;
  const paperR = x0 + bars.length * module + quiet * module;
  const line = border * module;
  const page = light * 0.85;
  const img = new Float64Array(width * height).fill(page);
  for (let y = Math.floor(barTop - 20); y < barBottom + 20; y++) {
    const onBars = y >= barTop && y < barBottom;
    for (let x = 0; x < width; x++) {
      let sum = 0;
      for (let s = 0; s < 4; s++) {
        const fx = x + (s + 0.5) / 4;
        let v = light;
        if ((fx >= paperL - line && fx < paperL) || (fx >= paperR && fx < paperR + line)) v = dark + 40;
        else if (fx < paperL - line || fx >= paperR + line) {
          const gap = 8 * module;
          const next = fx < paperL - line - gap || fx >= paperR + line + gap;
          v = neighbour && onBars && next && Math.floor(fx / module) % 3 === 0 ? dark : page;
        } else if (onBars) {
          const i = Math.floor((fx - x0) / module);
          if (i >= 0 && i < bars.length && bars[i] === '1') v = dark;
        }
        sum += v;
      }
      img[y * width + x] = sum / 4;
    }
  }
  let out = img;
  for (let pass = 0; pass < blur; pass++) {
    const next = new Float64Array(out.length);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const r = y * width;
        next[r + x] = (out[r + Math.max(0, x - 1)]! + 2 * out[r + x]! + out[r + Math.min(width - 1, x + 1)]!) / 4;
      }
    out = next;
  }
  const lum = new Uint8ClampedArray(width * height);
  for (let i = 0; i < lum.length; i++) lum[i] = out[i]! + (rand() - 0.5) * 2 * noise;
  return { lum, width, height };
}

const read = (f: ReturnType<typeof guideArea>) => decodeLuminance(f.lum, f.width, f.height);

describe('labels printed with too narrow a margin (before ADR 0053)', () => {
  it('reads the label as printed: 4 bar widths of margin, then the border line', () => {
    for (let seed = 1; seed <= 4; seed++) expect(read(guideArea('ING-007', { seed })), `frame ${seed}`).toBe('ING-007');
  });

  it('reads it with a thick border, a tighter margin, the next label beyond the border, and slight blur', () => {
    const cases: Array<[string, Print]> = [
      ['thick border', { border: 1 }],
      ['2 bar widths of margin', { quiet: 2, border: 1 }],
      ['next label past the border', { neighbour: true }],
      ['next label, slightly out of focus', { neighbour: true, blur: 4 }],
      ['slightly out of focus', { blur: 5 }],
      ['held further away', { module: 2.4 }],
    ];
    for (const [name, p] of cases)
      for (let seed = 1; seed <= 3; seed++) expect(read(guideArea('FG-001', { ...p, seed })), name).toBe('FG-001');
  });

  it('reads it in dim, grainy light (grain is not mistaken for bars)', () => {
    for (let seed = 1; seed <= 3; seed++) {
      expect(read(guideArea('RET-002', { seed, blur: 3, dark: 90, light: 165, noise: 12 }))).toBe('RET-002');
    }
  });

  it('reads every one of the 47 labels as printed, and never returns another code', () => {
    for (const id of ALL_ITEM_IDS) expect(read(guideArea(id, { seed: 3 })), id).toBe(id);
  });

  it('this is the case zxing alone rejects: a mark inside the quiet zone', () => {
    const f = guideArea('ING-001', { blur: 0 });
    const bin = rowBinarize(f.lum, f.width, f.height);
    expect(decodeIgnoringEdges(bin, f.width, f.height)?.text).toBe('ING-001');
    // With a proper 10-bar-width margin and no border, the first, plain attempt already reads it.
    const clean = guideArea('ING-001', { quiet: 12, border: 0 });
    expect(read(clean)).toBe('ING-001');
  });

  it('reports where the barcode is (used by the centre check)', () => {
    const f = guideArea('FG-003', { seed: 2 });
    const found = decodeLuminanceAt(f.lum, f.width, f.height)!;
    expect(found.text).toBe('FG-003');
    expect(Math.abs(found.x - f.width / 2)).toBeLessThan(40);
    expect(Math.abs(found.y - f.height / 2)).toBeLessThan(12 * 3.6 + 2);
  });

  it('still returns nothing for a blank or grainy picture', () => {
    expect(decodeLuminance(new Uint8ClampedArray(780 * 420).fill(190), 780, 420)).toBeNull();
    const rand = rng(9);
    expect(
      decodeLuminance(
        new Uint8ClampedArray(780 * 420).map(() => rand() * 255),
        780,
        420,
      ),
    ).toBeNull();
  });
});

describe('backup read through the centre of the picture', () => {
  it('accepts only a barcode near the centre, whichever way round the picture is', () => {
    expect(nearCentre(540, 960, 1080, 1920)).toBe(true);
    expect(nearCentre(960, 540, 1920, 1080)).toBe(true); // same point, sideways
    const limit = 1080 * CENTRE_TOLERANCE;
    expect(nearCentre(540 + limit - 1, 960, 1080, 1920)).toBe(true);
    expect(nearCentre(540, 960 + limit + 1, 1080, 1920)).toBe(false); // the label above or below
    expect(nearCentre(100, 960, 1080, 1920)).toBe(false); // a label at the edge
  });

  it('reads a thin strip across and one up and down through the centre', () => {
    const [across, upDown] = centreStrips(1080, 1920);
    expect(across).toEqual({ x: 216, y: 874, width: 648, height: 173 });
    expect(upDown).toEqual({ x: 454, y: 636, width: 173, height: 648 });
    // Centred and inside the picture for a sideways picture too.
    for (const s of centreStrips(1920, 1080)) {
      expect(Math.abs(s.x + s.width / 2 - 960)).toBeLessThanOrEqual(1);
      expect(Math.abs(s.y + s.height / 2 - 540)).toBeLessThanOrEqual(1);
      expect(s.x).toBeGreaterThanOrEqual(0);
      expect(s.y + s.height).toBeLessThanOrEqual(1080);
    }
  });

  it('runs on every third frame where the guide box found nothing, and starts over after a read', () => {
    const backup = createBackupSchedule();
    expect([backup.missed(), backup.missed(), backup.missed(), backup.missed()]).toEqual([false, false, true, false]);
    backup.hit();
    expect([backup.missed(), backup.missed(), backup.missed()]).toEqual([false, false, true]);
  });
});
