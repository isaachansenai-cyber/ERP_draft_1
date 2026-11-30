// Reads one video frame at a time (ADR 0052): the browser's BarcodeDetector when
// it supports Code 128 (fast, e.g. Chrome on Android), otherwise @zxing/library
// (e.g. Safari on iPhone), imported only now so it is not in the main bundle.

export interface FrameDecoder {
  readonly engine: 'native' | 'zxing';
  decode(video: HTMLVideoElement): Promise<string | null>;
}

interface NativeDetector {
  detect(source: HTMLVideoElement): Promise<Array<{ rawValue: string }>>;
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
          async decode(video) {
            const found = await detector.detect(video);
            return found[0]?.rawValue ?? null;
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
    async decode(video) {
      if (!ctx || !video.videoWidth || !video.videoHeight) return null;
      const scale = Math.min(1, MAX_DECODE_WIDTH / video.videoWidth);
      const w = Math.round(video.videoWidth * scale);
      const h = Math.round(video.videoHeight * scale);
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      ctx.drawImage(video, 0, 0, w, h);
      const { data } = ctx.getImageData(0, 0, w, h);
      return decodeLuminance(rgbaToLuminance(data, w, h), w, h);
    },
  };
}
