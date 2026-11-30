// Which part of the camera picture to read (ADR 0052, fix after the first phone
// test): only what is inside the amber guide box, so a neighbouring label on the
// label sheet is never read instead of the one the user is aiming at.

export interface Region {
  x: number;
  y: number;
  width: number;
  height: number;
}

type Rect = Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>;

/** Extra room around the guide box, as a fraction of its size, so a label that just touches the edge still reads. */
export const GUIDE_MARGIN = 0.1;

/**
 * Maps the on-screen guide box to camera-frame pixels for a <video> shown with
 * `object-fit: cover` (scaled to fill its box and centred, cropping the overflow).
 * Returns null while the video or the box has no size yet.
 */
export function guideRegionInFrame(
  videoBox: Rect,
  guideBox: Rect,
  frameWidth: number,
  frameHeight: number,
  margin = GUIDE_MARGIN,
): Region | null {
  if (!frameWidth || !frameHeight || !videoBox.width || !videoBox.height || !guideBox.width || !guideBox.height) {
    return null;
  }
  const scale = Math.max(videoBox.width / frameWidth, videoBox.height / frameHeight);
  const offsetX = (videoBox.width - frameWidth * scale) / 2;
  const offsetY = (videoBox.height - frameHeight * scale) / 2;
  const left = guideBox.left - videoBox.left - guideBox.width * margin;
  const top = guideBox.top - videoBox.top - guideBox.height * margin;
  const right = guideBox.left - videoBox.left + guideBox.width * (1 + margin);
  const bottom = guideBox.top - videoBox.top + guideBox.height * (1 + margin);
  const x0 = Math.max(0, Math.floor((left - offsetX) / scale));
  const y0 = Math.max(0, Math.floor((top - offsetY) / scale));
  const x1 = Math.min(frameWidth, Math.ceil((right - offsetX) / scale));
  const y1 = Math.min(frameHeight, Math.ceil((bottom - offsetY) / scale));
  if (x1 - x0 < 8 || y1 - y0 < 8) return null;
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** Of several barcodes found in a frame, the one whose centre is inside the region and nearest its centre. */
export function pickInRegion<T extends { boundingBox: { x: number; y: number; width: number; height: number } }>(
  found: T[],
  region: Region | undefined,
): T | null {
  if (!region) return found.length === 1 ? found[0]! : null; // without a region, never guess between several
  const cx = region.x + region.width / 2;
  const cy = region.y + region.height / 2;
  let best: T | null = null;
  let bestDistance = Infinity;
  for (const f of found) {
    const fx = f.boundingBox.x + f.boundingBox.width / 2;
    const fy = f.boundingBox.y + f.boundingBox.height / 2;
    const inside = fx >= region.x && fx <= region.x + region.width && fy >= region.y && fy <= region.y + region.height;
    const d = (fx - cx) ** 2 + (fy - cy) ** 2;
    if (inside && d < bestDistance) {
      best = f;
      bestDistance = d;
    }
  }
  return best;
}

/**
 * Accepts a code only after it is read on `required` decoded frames in a row
 * within `windowMs` (a different code starts over). A label glimpsed while the
 * phone moves is ignored; a label held in the box reads in a fraction of a second.
 */
export function createSteadyRead(required = 2, windowMs = 1500, now: () => number = () => Date.now()) {
  let candidate: { code: string; count: number; since: number } | null = null;
  return {
    /** Feed every decoded frame (null when nothing was read); returns the code once it is steady. */
    read(code: string | null): string | null {
      const t = now();
      if (candidate && t - candidate.since > windowMs) candidate = null;
      if (code === null) return null;
      if (!candidate || candidate.code !== code) {
        candidate = { code, count: 1, since: t };
      } else {
        candidate.count += 1;
      }
      if (candidate.count >= required) {
        candidate = null;
        return code;
      }
      return null;
    },
    reset(): void {
      candidate = null;
    },
  };
}
