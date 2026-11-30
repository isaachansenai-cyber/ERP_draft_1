// What a camera scan at the POS leads to (ADR 0052): a confirm step for a dish or
// retail item that can be sold now, or an explanation when it cannot. The same
// rules as the menu buttons: no price, switched off or sold out cannot be added.
// The server still checks stock and prices when the order is accepted.
import { interpretScan } from './draft';

export interface ScannableMenuItem {
  item_id: string;
  name: string;
  price_cents: number | null;
  is_available: boolean;
  unavailable_reason: string | null;
  portions_available: number;
  bottleneck_name: string | null;
}

export type PosScanOutcome =
  { kind: 'confirm'; item: ScannableMenuItem; inCart: number } | { kind: 'problem'; title: string; message: string };

export function posScanOutcome(
  code: string,
  menu: ScannableMenuItem[] | undefined,
  cart: Array<{ item_id: string; quantity: number }>,
): PosScanOutcome {
  if (!menu) {
    return { kind: 'problem', title: 'Menu still loading', message: 'Wait a moment and scan again.' };
  }
  const result = interpretScan(code, menu);
  if (result.kind === 'ingredient') {
    return {
      kind: 'problem',
      title: 'Ingredient — not sellable',
      message: `${result.code} is an ingredient label. Only dishes and retail items can be sold.`,
    };
  }
  if (result.kind === 'unknown') {
    return { kind: 'problem', title: 'Unknown code', message: `"${result.code}" is not an item on this menu.` };
  }
  const item = menu.find((m) => m.item_id === result.itemId)!;
  if (result.kind === 'unavailable') {
    return {
      kind: 'problem',
      title: `${item.name} is off the menu`,
      message: `It is switched off here${item.unavailable_reason ? ` (${item.unavailable_reason})` : ''}.`,
    };
  }
  if (item.price_cents === null) {
    return { kind: 'problem', title: `${item.name} has no price`, message: 'A manager must set its price first.' };
  }
  if (item.portions_available < 1) {
    return {
      kind: 'problem',
      title: `${item.name} is sold out`,
      message: `None can be made right now${item.bottleneck_name ? ` (limited by ${item.bottleneck_name})` : ''}.`,
    };
  }
  const inCart = cart.find((l) => l.item_id === item.item_id)?.quantity ?? 0;
  return { kind: 'confirm', item, inCart };
}
