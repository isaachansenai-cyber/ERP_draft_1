// Writes a short Y4M video of item labels for Chromium's fake camera
// (--use-file-for-fake-video-capture), so browser tests can scan real Code 128
// labels without a physical camera (ADR 0052, 0053). The target label sits in the
// centre (inside the scanner's guide box); optional neighbouring labels sit beside
// it ('row', a landscape view of the label sheet) or above and below it
// ('column', a phone held upright over the sheet), outside the box.
//
// `quiet` is the white margin around the bars in bar widths (12 = a proper label;
// 4 = how labels were printed before ADR 0053) and `border` the width in pixels
// of the label's printed border line just outside that margin (0 = none).
//
// Usage: node scripts/test/make-barcode-video.mjs <ITEM-ID> <out.y4m> [NEIGHBOUR-ID ...]
import { writeFileSync } from 'node:fs';
import JsBarcode from 'jsbarcode';

function pattern(code) {
  const out = {};
  JsBarcode(out, code, { format: 'CODE128' });
  return out.encodings.map((e) => e.data).join('');
}

export function barcodeVideo(
  code,
  {
    width = 1280,
    height = 720,
    module = 2,
    frames = 6,
    neighbours = [],
    quiet = 12,
    border = 0,
    layout = 'row',
    barHeight: bars = 0,
  } = {},
) {
  const y = new Uint8Array(width * height).fill(110); // a grey counter
  const margin = quiet * module;
  const barHeight = bars || Math.round(height * 0.16);
  const set = (x, row, v) => {
    if (x >= 0 && x < width && row >= 0 && row < height) y[row * width + x] = v;
  };
  /** One printed label: white paper with `margin` around the bars, then the border line. */
  const draw = (item, x0, top) => {
    const bars = pattern(item);
    const left = x0 - margin;
    const right = x0 + bars.length * module + margin;
    for (let row = top - 10 - border; row < top + barHeight + 10 + border; row++) {
      for (let x = left - border; x < right + border; x++) {
        const edge = x < left || x >= right || row < top - 10 || row >= top + barHeight + 10;
        const i = Math.floor((x - x0) / module);
        const isBar = row >= top && row < top + barHeight && i >= 0 && i < bars.length && bars[i] === '1';
        set(x, row, edge || isBar ? 25 : 235); // black bars and border, white label
      }
    }
  };
  const widthOf = (item) => pattern(item).length * module;
  const top = Math.round((height - barHeight) / 2);
  const x0 = Math.round((width - widthOf(code)) / 2);
  draw(code, x0, top);
  if (layout === 'column') {
    const step = barHeight + 2 * (10 + border) + Math.round(height * 0.12);
    if (neighbours[0]) draw(neighbours[0], Math.round((width - widthOf(neighbours[0])) / 2), top - step);
    if (neighbours[1]) draw(neighbours[1], Math.round((width - widthOf(neighbours[1])) / 2), top + step);
  } else {
    if (neighbours[0]) draw(neighbours[0], margin + border + 4, top);
    if (neighbours[1]) draw(neighbours[1], width - margin - border - 4 - widthOf(neighbours[1]), top);
  }
  const chroma = new Uint8Array((width / 2) * (height / 2)).fill(128);
  const header = Buffer.from(`YUV4MPEG2 W${width} H${height} F15:1 Ip A1:1 C420jpeg\n`);
  const frame = Buffer.concat([Buffer.from('FRAME\n'), Buffer.from(y), Buffer.from(chroma), Buffer.from(chroma)]);
  return Buffer.concat([header, ...Array.from({ length: frames }, () => frame)]);
}

/** A phone held upright over a label sheet printed before ADR 0053 (narrow margin, border line). */
export function phoneVideoOfOldLabel(code, neighbours = []) {
  return barcodeVideo(code, {
    width: 1080,
    height: 1920,
    module: 3,
    barHeight: 72, // printed bars are 24 bar widths tall
    quiet: 4,
    border: 2,
    layout: 'column',
    neighbours,
  });
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop())) {
  const [code, file, ...neighbours] = process.argv.slice(2);
  if (!code || !file) {
    console.error('Usage: node scripts/test/make-barcode-video.mjs <ITEM-ID> <out.y4m> [NEIGHBOUR-ID ...]');
    process.exit(1);
  }
  writeFileSync(file, barcodeVideo(code, { neighbours }));
  console.log(`Wrote ${file} (${code}${neighbours.length ? `, neighbours ${neighbours.join(', ')}` : ''})`);
}
