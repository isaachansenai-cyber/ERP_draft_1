// Reads one video frame at a time (ADR 0052): the browser's BarcodeDetector when
// it supports Code 128 (fast, e.g. Chrome on Android), otherwise @zxing/library
// (e.g. Safari or Chrome on iPhone), imported only now so it is not in the main bundle.
//
// The guide-box area is read first. If that finds nothing, every few frames two
// thin strips through the centre of the picture are read as a backup, one across
// and one up and down, and a barcode counts only when it sits near the centre
// (ADR 0053). The centre is the same point however the browser reports the
// picture's orientation, so the backup still works if the guide box maps to the
// wrong area on some phone; labels next to the aimed one fall outside the strips.

import { pickInRegion, type Region } from './region';

/** What the last decode did, for the diagnostics view (ADR 0053). */
export interface DecodeInfo {
  /** Which read produced the result: the guide box, the whole-picture backup, or nothing. */
  path: 'box' | 'centre' | 'none';
  /** Time spent on this frame, in ms. */
  ms: number;
  frameWidth: number;
  frameHeight: number;
  region: Region | null;
  /** What the decoder read before any check (a code outside the centre shows here but is not used). */
  raw: string | null;
}

export interface FrameDecoder {
  readonly engine: 'native' | 'zxing';
  /** Reads the barcode inside `region` (camera-frame pixels; the guide box), or the whole frame without one. */
  decode(video: HTMLVideoElement, region?: Region): Promise<string | null>;
  /** Details of the last decode (diagnostics only). */
  last?: DecodeInfo;
}

interface Found {
  rawValue: string;
  boundingBox: { x: number; y: number; width: number; height: number };
}
interface NativeDetector {
  detect(source: HTMLVideoElement): Promise<Found[]>;
}
interface NativeDetectorClass {
  new (options: { formats: string[] }): NativeDetector;
  getSupportedFormats(): Promise<string[]>;
}

/** Longest side of the guide-box area handed to zxing; larger areas only cost time. */
const MAX_DECODE_WIDTH = 960;
/** Longest side of the whole picture (no guide box yet) or of a backup strip. */
const MAX_FULL_SIDE = 1280;
/** Backup strips through the centre, as fractions of the picture's shorter side: long enough for a label at 25-30 cm, too thin to reach the labels above and below it. */
const STRIP_LENGTH = 0.6;
const STRIP_THICKNESS = 0.16;
/** The backup read runs on every this-many-th frame where the guide box found nothing. */
export const FULL_FRAME_EVERY = 3;
/**
 * How far from the picture's centre a backup read may be, as a fraction of the
 * picture's shorter side (about 3 cm on the label sheet at 25-30 cm): the aimed
 * label, not its neighbours.
 */
export const CENTRE_TOLERANCE = 0.12;

/** Whether a barcode centred at (x, y) is close enough to the centre of a w x h picture. */
export function nearCentre(x: number, y: number, w: number, h: number, tolerance = CENTRE_TOLERANCE): boolean {
  const limit = Math.min(w, h) * tolerance;
  return Math.abs(x - w / 2) <= limit && Math.abs(y - h / 2) <= limit;
}

/** The two backup strips through the centre of a w x h picture: across, then up and down. */
export function centreStrips(w: number, h: number): Region[] {
  const short = Math.min(w, h);
  const long = Math.round(short * STRIP_LENGTH);
  const thin = Math.round(short * STRIP_THICKNESS);
  const strip = (sw: number, sh: number): Region => ({
    x: Math.round((w - sw) / 2),
    y: Math.round((h - sh) / 2),
    width: sw,
    height: sh,
  });
  return [strip(long, thin), strip(thin, long)];
}

/** Counts frames where the guide box found nothing and says when to read the whole picture. */
export function createBackupSchedule(every = FULL_FRAME_EVERY) {
  let misses = 0;
  return {
    /** Call after a guide-box read; true when this frame should also read the whole picture. */
    missed(): boolean {
      misses += 1;
      return misses % every === 0;
    },
    hit(): void {
      misses = 0;
    },
  };
}

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

export async function createFrameDecoder(win: Window = window): Promise<FrameDecoder> {
  const Native = (win as unknown as { BarcodeDetector?: NativeDetectorClass }).BarcodeDetector;
  if (Native) {
    try {
      if ((await Native.getSupportedFormats()).includes('code_128')) {
        const detector = new Native({ formats: ['code_128'] });
        const decoder: FrameDecoder = {
          engine: 'native',
          async decode(video, region) {
            const t = now();
            const w = video.videoWidth;
            const h = video.videoHeight;
            const found = await detector.detect(video);
            // Several labels can be in view: the one inside the guide box counts…
            let hit = pickInRegion(found, region);
            let path: DecodeInfo['path'] = hit ? 'box' : 'none';
            // …or, failing that, one at the centre of the picture.
            if (!hit && region) {
              hit =
                found.find((f) =>
                  nearCentre(
                    f.boundingBox.x + f.boundingBox.width / 2,
                    f.boundingBox.y + f.boundingBox.height / 2,
                    w,
                    h,
                  ),
                ) ?? null;
              if (hit) path = 'centre';
            }
            decoder.last = {
              path,
              ms: now() - t,
              frameWidth: w,
              frameHeight: h,
              region: region ?? null,
              raw: hit?.rawValue ?? found[0]?.rawValue ?? null,
            };
            return hit?.rawValue ?? null;
          },
        };
        return decoder;
      }
    } catch {
      // Fall back to zxing.
    }
  }
  const { decodeLuminanceAt, rgbaToLuminance } = await import('./decode');
  const canvas = win.document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const backup = createBackupSchedule();

  /** Reads `src` (frame pixels) scaled so its longest side is at most `maxSide`; position in frame pixels. */
  function read(video: HTMLVideoElement, src: Region, maxSide: number) {
    const scale = Math.min(1, maxSide / Math.max(src.width, src.height));
    const w = Math.max(1, Math.round(src.width * scale));
    const h = Math.max(1, Math.round(src.height * scale));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    ctx!.drawImage(video, src.x, src.y, src.width, src.height, 0, 0, w, h);
    const { data } = ctx!.getImageData(0, 0, w, h);
    const found = decodeLuminanceAt(rgbaToLuminance(data, w, h), w, h);
    return found ? { text: found.text, x: src.x + found.x / scale, y: src.y + found.y / scale } : null;
  }

  const decoder: FrameDecoder = {
    engine: 'zxing',
    async decode(video, region) {
      const fw = video.videoWidth;
      const fh = video.videoHeight;
      if (!ctx || !fw || !fh) return null;
      const t = now();
      const whole = { x: 0, y: 0, width: fw, height: fh };
      let text: string | null = null;
      let raw: string | null = null;
      let path: DecodeInfo['path'] = 'none';
      // Only the guide-box area is read first, so a neighbouring label is never picked up.
      const boxRead = read(video, region ?? whole, region ? MAX_DECODE_WIDTH : MAX_FULL_SIDE);
      if (boxRead) {
        backup.hit();
        text = raw = boxRead.text;
        path = 'box';
      } else if (region && backup.missed()) {
        for (const strip of centreStrips(fw, fh)) {
          const found = read(video, strip, MAX_FULL_SIDE);
          raw = found?.text ?? raw;
          if (found && nearCentre(found.x, found.y, fw, fh)) {
            text = found.text;
            path = 'centre';
            break;
          }
        }
      }
      decoder.last = { path, ms: now() - t, frameWidth: fw, frameHeight: fh, region: region ?? null, raw };
      return text;
    },
  };
  return decoder;
}
