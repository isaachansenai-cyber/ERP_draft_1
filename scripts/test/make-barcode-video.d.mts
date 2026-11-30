/** Y4M video of item labels for Chromium's fake camera (ADR 0052): the target in the centre, optional neighbours at the edges. */
export function barcodeVideo(
  code: string,
  options?: { width?: number; height?: number; module?: number; frames?: number; neighbours?: string[] },
): Buffer;
