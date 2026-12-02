// Screen side of the edge-case fixes and the "How this ERP was built" page
// (ADR 0055): the receiving price check, pack conversions for corrections, the
// kitchen expiry message and the snapshot page.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { asPacks } from '../../src/components/ReceiptCorrections';
import { priceFarFromPo } from '../../src/lib/receiving';
import { AboutPage } from '../../src/pages/AboutPage';
import { expiryMessage } from '../../src/pages/KitchenPage';

afterEach(cleanup);

describe('receiving price check', () => {
  it('flags a pack cost more than 50% above or below the purchase order', () => {
    expect(priceFarFromPo(52_000, 5_200)).toBe(true); // an extra zero
    expect(priceFarFromPo(520, 5_200)).toBe(true); // a missing zero
    expect(priceFarFromPo(7_800, 5_200)).toBe(false); // exactly +50% is allowed
    expect(priceFarFromPo(7_801, 5_200)).toBe(true);
    expect(priceFarFromPo(2_600, 5_200)).toBe(false); // exactly −50%
    expect(priceFarFromPo(5_500, 5_200)).toBe(false);
    expect(priceFarFromPo(null, 5_200)).toBe(false); // no cost typed: the PO price is used
    expect(priceFarFromPo(100, 0)).toBe(false); // a free item has nothing to compare with
  });
});

describe('receipt corrections', () => {
  it('shows a line in packs and pack cost from base units and cost per base unit', () => {
    expect(asPacks({ pack_base_qty: '10000' }, '20000', '0.0052')).toEqual({ packs: 2, packCostCents: 5200 });
    expect(asPacks({ pack_base_qty: null }, '12', '2.5')).toEqual({ packs: 12, packCostCents: 250 });
  });
});

describe('kitchen expiry warning', () => {
  const w = {
    order_id: 'o1',
    pickup_code: 'PRO-0007',
    due_date: '2026-12-05',
    items: [
      {
        item_id: 'ING-001',
        name: 'Boneless chicken thighs',
        use_by_date: '2026-12-03',
        quantity: '180.000000',
        base_unit: 'g',
      },
    ],
  };
  it('says what expires, when, and what to do', () => {
    expect(expiryMessage(w, '2026-12-02')).toBe(
      'Reserved stock expiring before this order is due on 2026-12-05: Boneless chicken thighs (180 g) expires 2026-12-03. ' +
        'Start it before then, or a manager may need to cancel it.',
    );
    expect(
      expiryMessage(
        { ...w, due_date: '2026-12-02', items: [{ ...w.items[0]!, use_by_date: '2026-12-02' }] },
        '2026-12-02',
      ),
    ).toBe(
      'Reserved stock expiring: Boneless chicken thighs (180 g) expires today. Start it before then, or a manager may need to cancel it.',
    );
  });
});

describe('How this ERP was built', () => {
  it('is a dated snapshot naming the AI and services used', () => {
    render(<AboutPage />);
    expect(screen.getByRole('heading', { name: 'How this ERP was built' })).toBeTruthy();
    expect(screen.getByTestId('about-snapshot').textContent).toMatch(/snapshot as of 2026-12-02/);
    expect(screen.getByRole('heading', { name: /Claude Code \(Anthropic\)/ })).toBeTruthy();
    expect(screen.getByRole('heading', { name: /Ask the ERP/ })).toBeTruthy();
    for (const s of ['Supabase', 'GitHub', 'Vercel']) expect(screen.getByTestId(`about-${s}`)).toBeTruthy();
    expect(screen.getByTestId('about-Supabase').textContent).toMatch(/Auth/);
    expect(screen.getByTestId('about-GitHub').textContent).toMatch(/CI checks/);
    expect(screen.getByTestId('about-GitHub').textContent).toMatch(/Logs/);
  });
});
