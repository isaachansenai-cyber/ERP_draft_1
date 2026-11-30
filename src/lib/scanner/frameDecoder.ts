// Reads one video frame at a time (ADR 0052): the browser's BarcodeDetector when
// it supports Code 128 (fast, e.g. Chrome on Android), otherwise @zxing/library
// (e.g. Safari on iPhone), imported only now so it is not in the main bundle.

import { pickInRegion, type Region } from './region';

export interface FrameDecoder {
  readonly engine: 'native' | 'zxing';
  /** Reads the barcode inside `region` (camera-frame pixels; the guide box), or the whole frame without one. */
  decode(video: HTMLVideoElement, region?: Region): Promise<string | null>;
}

interface NativeDetector {
  detect(
    source: HTMLVideoElement,
  ): Promise<Array<{ rawValue: string; boundingBox: { x: number; y: number; width: number; height: number } }>>;
}
interface NativeDetectorClass {
  new (options: { formats: string[] }): NativeDetector;
  getSupportedFormats(): Promise<string[]>;
}

/** Longest side of the frame handed to zxing; larger frames only cost time. */
const MAX_DECODE_WIDTH = 960;

export async function createFrameDecoder(win: Window = window): Promise<FrameDecoder> {
  const Native = (win as unknown as { BarcodeDetector?: NativeDetectorClass }).BarcodeDetector;
  if (Native) {
    try {
      if ((await Native.getSupportedFormats()).includes('code_128')) {
        const detector = new Native({ formats: ['code_128'] });
        return {
          engine: 'native',
          async decode(video, region) {
            // Several labels can be in view: only the one inside the guide box counts.
            return pickInRegion(await detector.detect(video), region)?.rawValue ?? null;
          },
        };
      }
    } catch {
      // Fall back to zxing.
    }
  }
  const { decodeLuminance, rgbaToLuminance } = await import('./decode');
  const canvas = win.document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  return {
    engine: 'zxing',
    async decode(video, region) {
      if (!ctx || !video.videoWidth || !video.videoHeight) return null;
      // Only the guide-box area is read, so a neighbouring label is never picked up.
      const src = region ?? { x: 0, y: 0, width: video.videoWidth, height: video.videoHeight };
      const scale = Math.min(1, MAX_DECODE_WIDTH / src.width);
      const w = Math.round(src.width * scale);
      const h = Math.round(src.height * scale);
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      ctx.drawImage(video, src.x, src.y, src.width, src.height, 0, 0, w, h);
      const { data } = ctx.getImageData(0, 0, w, h);
      return decodeLuminance(rgbaToLuminance(data, w, h), w, h);
    },
  };
}
