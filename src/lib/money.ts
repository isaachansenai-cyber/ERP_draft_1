import Decimal from 'decimal.js';

// Display-only mirror of the server's order money rules (CLAUDE.md §5.5). The
// server recomputes everything on acceptance; these numbers are an estimate
// shown on the unsent draft and must match the server for the same inputs.

/**
 * A discount percentage as typed: digits with up to two decimals, 0 to 100
 * (e.g. "10" or "12.5", no % sign). Returns the text, or null when invalid.
 */
export function parseDiscountPercent(text: string): string | null {
  const t = text.trim();
  if (t === '') return '0';
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(t) || Number(t) > 100) return null;
  return t;
}

/**
 * Order-wide discount in cents, allocated by largest remainder (ties by line order).
 * A percentage that is not a valid number counts as no discount here: this is only
 * the on-screen estimate, the field shows the problem and the server validates again.
 */
export function allocateDiscount(lineGross: number[], percent: string | number): number[] {
  const total = lineGross.reduce((a, b) => a + b, 0);
  const valid = typeof percent === 'number' ? Number.isFinite(percent) : parseDiscountPercent(percent) !== null;
  const pct = new Decimal(valid ? percent || 0 : 0);
  if (total === 0 || pct.lte(0)) return lineGross.map(() => 0);
  const discTotal = new Decimal(total).mul(pct).div(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber();
  const exact = lineGross.map((g) => new Decimal(discTotal).mul(g).div(total));
  const floors = exact.map((e) => e.floor().toNumber());
  let leftover = discTotal - floors.reduce((a, b) => a + b, 0);
  const order = exact
    .map((e, i) => ({ i, rem: e.minus(e.floor()) }))
    .sort((a, b) => b.rem.comparedTo(a.rem) || a.i - b.i);
  const out = [...floors];
  for (const { i } of order) {
    if (leftover <= 0) break;
    out[i] = (out[i] ?? 0) + 1;
    leftover -= 1;
  }
  return out;
}

/** Per-line tax, rounded half up to cents. */
export function lineTax(netCents: number, rate: string | number): number {
  return new Decimal(netCents).mul(rate).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber();
}

export interface OrderEstimate {
  gross: number;
  discount: number;
  net: number;
  tax: number;
  total: number;
}

export function estimateOrder(
  lines: Array<{ unitPrice: number; quantity: number }>,
  percent: string,
  rate: string | null,
): OrderEstimate {
  const gross = lines.map((l) => l.unitPrice * l.quantity);
  const disc = allocateDiscount(gross, percent);
  const net = gross.map((g, i) => g - (disc[i] ?? 0));
  const tax = rate === null ? 0 : net.reduce((sum, n) => sum + lineTax(n, rate), 0);
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  return { gross: sum(gross), discount: sum(disc), net: sum(net), tax, total: sum(net) + tax };
}
