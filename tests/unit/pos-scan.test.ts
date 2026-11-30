// POS camera scans (ADR 0052): which scans open the confirm step and which are explained.
import { describe, expect, it } from 'vitest';
import { posScanOutcome, type ScannableMenuItem } from '../../src/lib/posScan';

const item = (over: Partial<ScannableMenuItem> & { item_id: string }): ScannableMenuItem => ({
  name: over.item_id,
  price_cents: 1599,
  is_available: true,
  unavailable_reason: null,
  portions_available: 10,
  bottleneck_name: null,
  ...over,
});
const menu = [
  item({ item_id: 'FG-001', name: 'Brazilian Chicken Strogonoff' }),
  item({ item_id: 'FG-002', name: 'Tacos', is_available: false, unavailable_reason: 'manager override' }),
  item({ item_id: 'FG-003', name: 'Khorkhog', portions_available: 0, bottleneck_name: 'Chicken thighs' }),
  item({ item_id: 'RET-001', name: 'Sauce', price_cents: null }),
];

describe('POS camera scan outcome', () => {
  it('a sellable dish opens the confirm step with what is already in the cart', () => {
    const out = posScanOutcome(' fg-001 ', menu, [{ item_id: 'FG-001', quantity: 2 }]);
    expect(out).toMatchObject({ kind: 'confirm', item: { item_id: 'FG-001' }, inCart: 2 });
  });

  it('explains everything that cannot be added, like the menu buttons', () => {
    const problem = (code: string) => {
      const out = posScanOutcome(code, menu, []);
      if (out.kind !== 'problem') throw new Error(`expected a problem for ${code}`);
      return `${out.title}: ${out.message}`;
    };
    expect(problem('ING-001')).toBe(
      'Ingredient — not sellable: ING-001 is an ingredient label. Only dishes and retail items can be sold.',
    );
    expect(problem('XYZ')).toBe('Unknown code: "XYZ" is not an item on this menu.');
    expect(problem('FG-002')).toBe('Tacos is off the menu: It is switched off here (manager override).');
    expect(problem('FG-003')).toBe('Khorkhog is sold out: None can be made right now (limited by Chicken thighs).');
    expect(problem('RET-001')).toBe('Sauce has no price: A manager must set its price first.');
  });

  it('never reports an unknown code before the menu has loaded', () => {
    expect(posScanOutcome('FG-001', undefined, [])).toMatchObject({ kind: 'problem', title: 'Menu still loading' });
  });
});
