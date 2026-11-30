// Camera scans on manager forms (ADR 0052, session 4): receiving a delivery and
// stock counts. A scan finds the form line(s) for that ingredient; the confirm
// step adds the scanned quantity to what is already entered. Nothing is posted:
// the scan only fills the form, and the posting RPC validates as before.
import Decimal from 'decimal.js';

export interface ScanLine {
  /** The form's own key for the line (PO line id, lot:condition, item id). */
  key: string;
  itemId: string;
  itemName: string;
  /** Which line this is when an item has several (lot, condition, pack). */
  label: string;
  /** Extra context shown in the confirm step (open packs, snapshot, use-by). */
  detail?: string;
  /** What is entered in the form now ('' when empty). */
  current: string;
}

export type FormScanOutcome =
  | { kind: 'choose'; itemId: string; itemName: string; lines: ScanLine[] }
  | { kind: 'problem'; title: string; message: string };

export type FormScanContext = 'receiving' | 'count';

export function formScanOutcome(raw: string, lines: ScanLine[], context: FormScanContext): FormScanOutcome {
  const code = raw.trim().toUpperCase();
  const matches = lines.filter((l) => l.itemId.toUpperCase() === code);
  if (matches.length > 0) {
    return { kind: 'choose', itemId: matches[0]!.itemId, itemName: matches[0]!.itemName, lines: matches };
  }
  if (/^FG-\d{3}$/.test(code)) {
    return {
      kind: 'problem',
      title: 'Dish, not a stocked ingredient',
      message: `${code} is a dish label. Dishes are not ${context === 'receiving' ? 'received' : 'counted'}; scan the ingredient labels.`,
    };
  }
  if (!/^[A-Z]{2,4}-\d{3}$/.test(code)) {
    return { kind: 'problem', title: 'Unknown code', message: `"${code}" is not an item label.` };
  }
  return context === 'receiving'
    ? { kind: 'problem', title: 'Not on this purchase order', message: `${code} is not on this purchase order.` }
    : { kind: 'problem', title: 'Not in this count', message: `${code} is not one of the items in this count.` };
}

/** Exact decimal sum of what is entered and what was scanned (never JS float arithmetic). */
export function addQuantity(current: string, scanned: string): string {
  const base = current.trim() === '' ? new Decimal(0) : new Decimal(current.trim());
  return base.plus(new Decimal(scanned)).toFixed();
}

/** True when the entered text is a usable number for addQuantity. */
export function isEnteredNumber(current: string): boolean {
  if (current.trim() === '') return true;
  try {
    return new Decimal(current.trim()).isFinite();
  } catch {
    return false;
  }
}
