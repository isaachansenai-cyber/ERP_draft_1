// Camera scans on receiving and count forms (ADR 0052, session 4).
import { describe, expect, it } from 'vitest';
import { addQuantity, formScanOutcome, isEnteredNumber, type ScanLine } from '../../src/lib/formScan';

const line = (key: string, itemId: string, label: string, current = ''): ScanLine => ({
  key,
  itemId,
  itemName: itemId === 'ING-001' ? 'Chicken thighs' : 'Garlic',
  label,
  current,
});
const lines = [
  line('a', 'ING-001', 'Lot L1 · sellable', '500'),
  line('b', 'ING-001', 'Lot L2 · quarantined'),
  line('c', 'ING-006', 'Lot G1 · sellable'),
];

describe('form scan outcome', () => {
  it('finds every line for the scanned ingredient, so the right lot can be picked', () => {
    const out = formScanOutcome(' ing-001 ', lines, 'count');
    expect(out).toMatchObject({ kind: 'choose', itemId: 'ING-001', itemName: 'Chicken thighs' });
    if (out.kind === 'choose') expect(out.lines.map((l) => l.key)).toEqual(['a', 'b']);
    expect(formScanOutcome('ING-006', lines, 'receiving')).toMatchObject({ kind: 'choose', lines: [{ key: 'c' }] });
  });

  it('explains dishes, items not on the form and unknown codes', () => {
    const msg = (code: string, ctx: 'receiving' | 'count') => {
      const out = formScanOutcome(code, lines, ctx);
      return out.kind === 'problem' ? `${out.title}: ${out.message}` : 'choose';
    };
    expect(msg('FG-001', 'receiving')).toBe(
      'Dish, not a stocked ingredient: FG-001 is a dish label. Dishes are not received; scan the ingredient labels.',
    );
    expect(msg('FG-002', 'count')).toMatch(/Dishes are not counted/);
    expect(msg('ING-040', 'receiving')).toBe('Not on this purchase order: ING-040 is not on this purchase order.');
    expect(msg('ING-040', 'count')).toBe('Not in this count: ING-040 is not one of the items in this count.');
    expect(msg('hello', 'count')).toBe('Unknown code: "HELLO" is not an item label.');
  });
});

describe('adding scanned quantities', () => {
  it('adds exactly, without floating-point drift', () => {
    expect(addQuantity('', '2')).toBe('2');
    expect(addQuantity('0.1', '0.2')).toBe('0.3');
    expect(addQuantity('1250.125', '0.875')).toBe('1251');
    expect(addQuantity(' 3 ', '1.5')).toBe('4.5');
  });

  it('only adds to a field that holds a number', () => {
    expect(isEnteredNumber('')).toBe(true);
    expect(isEnteredNumber('12.5')).toBe(true);
    expect(isEnteredNumber('abc')).toBe(false);
  });
});
