// Writes a short Y4M video of item labels for Chromium's fake camera
// (--use-file-for-fake-video-capture), so browser tests can scan real Code 128
// labels without a physical camera (ADR 0052). The target label sits in the
// centre (inside the scanner's guide box); optional neighbouring labels sit at
// the left and right edges, outside the box, like the label sheet.
//
// Usage: node scripts/test/make-barcode-video.mjs <ITEM-ID> <out.y4m> [NEIGHBOUR-ID ...]
import { writeFileSync } from 'node:fs';
import JsBarcode from 'jsbarcode';

function pattern(code) {
  const out = {};
  JsBarcode(out, code, { format: 'CODE128' });
  return out.encodings.map((e) => e.data).join('');
}

export function barcodeVideo(code, { width = 1280, height = 720, module = 2, frames = 6, neighbours = [] } = {}) {
  const y = new Uint8Array(width * height).fill(110); // a grey counter
  const quiet = 12 * module;
  const top = Math.round(height * 0.42);
  const bottom = Math.round(height * 0.58);
  const draw = (item, x0) => {
    const bars = pattern(item);
    for (let row = top - 10; row < bottom + 10; row++) {
      for (let x = Math.max(0, x0 - quiet); x < Math.min(width, x0 + bars.length * module + quiet); x++) {
        const i = Math.floor((x - x0) / module);
        const isBar = row >= top && row < bottom && i >= 0 && i < bars.length && bars[i] === '1';
        y[row * width + x] = isBar ? 25 : 235; // white label, black bars
      }
    }
    return bars.length * module;
  };
  const targetWidth = pattern(code).length * module;
  draw(code, Math.round((width - targetWidth) / 2));
  if (neighbours[0]) draw(neighbours[0], quiet + 4);
  if (neighbours[1]) draw(neighbours[1], width - quiet - 4 - pattern(neighbours[1]).length * module);
  const chroma = new Uint8Array((width / 2) * (height / 2)).fill(128);
  const header = Buffer.from(`YUV4MPEG2 W${width} H${height} F15:1 Ip A1:1 C420jpeg\n`);
  const frame = Buffer.concat([Buffer.from('FRAME\n'), Buffer.from(y), Buffer.from(chroma), Buffer.from(chroma)]);
  return Buffer.concat([header, ...Array.from({ length: frames }, () => frame)]);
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
