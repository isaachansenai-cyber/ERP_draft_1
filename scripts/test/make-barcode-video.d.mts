/**
 * Y4M video of item labels for Chromium's fake camera (ADR 0052, 0053): the target in the centre,
 * optional neighbours beside it ('row') or above and below it ('column').
 */
export function barcodeVideo(
  code: string,
  options?: {
    width?: number;
    height?: number;
    module?: number;
    frames?: number;
    neighbours?: string[];
    /** White margin around the bars, in bar widths (12 = a proper label, 4 = labels printed before ADR 0053). */
    quiet?: number;
    /** Width in pixels of the printed border line just outside the margin (0 = none). */
    border?: number;
    layout?: 'row' | 'column';
    /** Bar height in pixels (default 16% of the frame height). */
    barHeight?: number;
  },
): Buffer;

/** A phone held upright over a label sheet printed before ADR 0053 (narrow margin, border line). */
export function phoneVideoOfOldLabel(code: string, neighbours?: string[]): Buffer;
