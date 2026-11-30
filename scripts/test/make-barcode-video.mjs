// Writes a short Y4M video of an item label for Chromium's fake camera
// (--use-file-for-fake-video-capture), so browser tests can scan a real Code 128
// label without a physical camera (ADR 0052).
//
// Usage: node scripts/test/make-barcode-video.mjs <ITEM-ID> <out.y4m>
import { writeFileSync } from 'node:fs';
import JsBarcode from 'jsbarcode';

export function barcodeVideo(code, { width = 640, height = 360, module = 4, frames = 15 } = {}) {
  const out = {};
  JsBarcode(out, code, { format: 'CODE128' });
  const bars = out.encodings.map((e) => e.data).join('');
  const y = new Uint8Array(width * height).fill(110); // a grey counter
  const barWidth = bars.length * module;
  const x0 = Math.round((width - barWidth) / 2);
  const quiet = 12 * module;
  const top = Math.round(height * 0.3);
  const bottom = Math.round(height * 0.7);
  for (let row = top - 10; row < bottom + 10; row++) {
    for (let x = x0 - quiet; x < x0 + barWidth + quiet; x++) {
      const i = Math.floor((x - x0) / module);
      const isBar = row >= top && row < bottom && i >= 0 && i < bars.length && bars[i] === '1';
      y[row * width + x] = isBar ? 25 : 235; // white label, black bars
    }
  }
  const chroma = new Uint8Array((width / 2) * (height / 2)).fill(128);
  const header = Buffer.from(`YUV4MPEG2 W${width} H${height} F15:1 Ip A1:1 C420jpeg\n`);
  const frame = Buffer.concat([Buffer.from('FRAME\n'), Buffer.from(y), Buffer.from(chroma), Buffer.from(chroma)]);
  return Buffer.concat([header, ...Array.from({ length: frames }, () => frame)]);
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop())) {
  const [code, file] = process.argv.slice(2);
  if (!code || !file) {
    console.error('Usage: node scripts/test/make-barcode-video.mjs <ITEM-ID> <out.y4m>');
    process.exit(1);
  }
  writeFileSync(file, barcodeVideo(code));
  console.log(`Wrote ${file} (${code})`);
}
