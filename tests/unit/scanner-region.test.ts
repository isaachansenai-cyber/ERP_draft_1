// Reading only the guide box (ADR 0052, fix after the first phone test): with a
// dish label and an ingredient label side by side, only the one in the box is
// read; a code counts only once it is read the same on consecutive frames.
import JsBarcode from 'jsbarcode';
import { describe, expect, it } from 'vitest';
import { cropLuminance, decodeLuminance } from '../../src/lib/scanner/decode';
import { createSteadyRead, guideRegionInFrame, pickInRegion } from '../../src/lib/scanner/region';

function bars(code: string): string {
  const out: { encodings?: Array<{ data: string }> } = {};
  JsBarcode(out, code, { format: 'CODE128' });
  return out.encodings!.map((e) => e.data).join('');
}

/** A grey counter with white labels drawn at the given x positions (module = pixels per bar unit). */
function sheet(labels: Array<{ code: string; x: number }>, width = 1280, height = 400, module = 3) {
  const img = new Uint8ClampedArray(width * height).fill(110);
  for (const { code, x } of labels) {
    const pattern = bars(code);
    const quiet = 12 * module;
    for (let y = 120; y < 280; y++) {
      for (let px = x - quiet; px < x + pattern.length * module + quiet; px++) {
        const i = Math.floor((px - x) / module);
        img[y * width + px] = i >= 0 && i < pattern.length && pattern[i] === '1' ? 25 : 235;
      }
    }
  }
  return { img, width, height };
}

describe('only the label inside the guide box is read', () => {
  // Dish label on the left, ingredient label on the right, both fully in view.
  const s = sheet([
    { code: 'FG-001', x: 80 },
    { code: 'ING-006', x: 760 },
  ]);
  const labelWidth = 101 * 3 + 2 * 36; // bars + quiet zones

  it('a box around either label reads exactly that label', () => {
    const left = { x: 40, y: 100, width: labelWidth + 20, height: 200 };
    const right = { x: 720, y: 100, width: labelWidth + 20, height: 200 };
    for (const [region, code] of [
      [left, 'FG-001'],
      [right, 'ING-006'],
    ] as const) {
      expect(decodeLuminance(cropLuminance(s.img, s.width, region), region.width, region.height)).toBe(code);
    }
  });

  it('reading the whole frame would pick one of the two (the bug this fixes)', () => {
    expect(['FG-001', 'ING-006']).toContain(decodeLuminance(s.img, s.width, s.height));
  });

  it('a box that cuts through a label reads nothing rather than a neighbour', () => {
    const half = { x: 760, y: 100, width: 120, height: 200 };
    expect(decodeLuminance(cropLuminance(s.img, s.width, half), half.width, half.height)).toBeNull();
  });
});

describe('guide box to camera pixels', () => {
  it('maps a centred box through object-fit: cover (portrait phone, landscape-shaped frame)', () => {
    // 390 × 700 video area showing a 1920 × 1080 frame: scale = 700/1080, sides cropped.
    const video = { left: 0, top: 100, width: 390, height: 700 };
    const guide = { left: 78, top: 386, width: 234, height: 128 };
    const r = guideRegionInFrame(video, guide, 1920, 1080, 0)!;
    const scale = 700 / 1080;
    const offsetX = (390 - 1920 * scale) / 2;
    expect(r.x).toBe(Math.floor((78 - offsetX) / scale));
    expect(r.width).toBeCloseTo(234 / scale, -1);
    expect(r.y).toBe(Math.floor((286 - 0) / scale));
    expect(r.height).toBeCloseTo(128 / scale, -1);
    // The box is in the middle of the frame.
    expect(Math.abs(r.x + r.width / 2 - 960)).toBeLessThan(3);
  });

  it('adds a small margin and never leaves the frame', () => {
    const video = { left: 0, top: 0, width: 1000, height: 500 };
    const tight = guideRegionInFrame(video, { left: 400, top: 200, width: 200, height: 100 }, 1000, 500, 0)!;
    const loose = guideRegionInFrame(video, { left: 400, top: 200, width: 200, height: 100 }, 1000, 500, 0.1)!;
    expect(loose.width).toBeGreaterThan(tight.width);
    const edge = guideRegionInFrame(video, { left: -50, top: -50, width: 300, height: 300 }, 1000, 500)!;
    expect(edge.x).toBe(0);
    expect(edge.y).toBe(0);
  });

  it('waits until the video and the box have a size', () => {
    const box = { left: 0, top: 0, width: 100, height: 100 };
    expect(guideRegionInFrame(box, box, 0, 0)).toBeNull();
    expect(guideRegionInFrame({ ...box, width: 0 }, box, 640, 480)).toBeNull();
  });
});

describe('built-in detector results', () => {
  const at = (rawValue: string, x: number) => ({ rawValue, boundingBox: { x, y: 100, width: 200, height: 80 } });
  const region = { x: 500, y: 50, width: 400, height: 200 };

  it('takes the barcode inside the box, nearest its centre', () => {
    expect(pickInRegion([at('FG-001', 50), at('ING-006', 600), at('ING-007', 1200)], region)?.rawValue).toBe('ING-006');
    expect(pickInRegion([at('FG-001', 50)], region)).toBeNull(); // only a neighbour in view
  });

  it('without a box, never guesses between several', () => {
    expect(pickInRegion([at('FG-001', 50), at('ING-006', 600)], undefined)).toBeNull();
    expect(pickInRegion([at('FG-001', 50)], undefined)?.rawValue).toBe('FG-001');
  });
});

describe('steady read', () => {
  it('needs the same code on two frames in a row', () => {
    let t = 0;
    const s = createSteadyRead(2, 1500, () => t);
    expect(s.read('FG-001')).toBeNull();
    t = 150;
    expect(s.read('FG-001')).toBe('FG-001');
  });

  it('ignores a glimpse of another label and alternating reads', () => {
    let t = 0;
    const s = createSteadyRead(2, 1500, () => t);
    for (const code of ['FG-001', 'ING-006', 'FG-001', 'ING-006']) {
      t += 150;
      expect(s.read(code)).toBeNull();
    }
  });

  it('a blurry frame in between does not reset it, but a long gap does', () => {
    let t = 0;
    const s = createSteadyRead(2, 1500, () => t);
    s.read('FG-001');
    t = 150;
    expect(s.read(null)).toBeNull();
    t = 300;
    expect(s.read('FG-001')).toBe('FG-001');
    s.read('ING-006');
    t = 3000;
    expect(s.read('ING-006')).toBeNull(); // the first read expired
  });
});
