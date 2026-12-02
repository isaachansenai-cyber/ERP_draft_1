// Receiving checks shown on screen before posting (ADR 0055). The server applies
// the same rules again; these only explain them early.

/** A pack cost more than this far from the purchase order's (either way) needs an explicit acknowledgement. */
export const PRICE_CHECK_RATIO = 0.5;

/** True when an entered pack cost is more than 50% above or below the PO's pack cost. */
export function priceFarFromPo(enteredCents: number | null | undefined, poCents: number): boolean {
  if (enteredCents === null || enteredCents === undefined || poCents <= 0) return false;
  return enteredCents > poCents * (1 + PRICE_CHECK_RATIO) || enteredCents < poCents * (1 - PRICE_CHECK_RATIO);
}

/** Reason codes that apply to receiving corrections. */
export const RECEIPT_CORRECTION_REASONS = [
  { code: 'RECEIVING_ERROR', label: 'Receiving error (typo, wrong count)' },
  { code: 'WRONG_ITEM', label: 'Wrong item received' },
  { code: 'DAMAGED_SEAL', label: 'Damaged packaging, sent back' },
  { code: 'OTHER', label: 'Other' },
] as const;
