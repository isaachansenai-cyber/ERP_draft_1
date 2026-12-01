// Adding suppliers and the items they sell (0032): owner only, with contact
// info, payment terms and a quoted lead time. Pilot database, real API.
import { describe, expect, it } from 'vitest';
import { as, code, key, ok, sql } from './helpers';

describe('add a supplier (owner only)', () => {
  it('creates the next SUP-NN with contact info and payment terms, then an item with pack and quoted lead time', async () => {
    const owner = await as('owner');
    const created = await ok<{ supplier_id: string }>(owner, 'create_supplier', {
      p_request_key: key(),
      p_name: 'Ops Test Produce Co',
      p_phone: '801-555-0100',
      p_contact_email: 'orders@ops-test.example.invalid',
      p_address: '1 Test St, Provo, UT',
      p_payment_terms_days: 30,
      p_what_we_buy: 'Produce',
    });
    expect(created.supplier_id).toMatch(/^SUP-\d{2}$/);
    const [s] = await sql<{ name: string; payment_terms_days: number; contact_email: string; phone: string }>(
      `select name, payment_terms_days, contact_email, phone from public.suppliers where supplier_id = $1`,
      [created.supplier_id],
    );
    expect(s).toEqual({
      name: 'Ops Test Produce Co',
      payment_terms_days: 30,
      contact_email: 'orders@ops-test.example.invalid',
      phone: '801-555-0100',
    });

    await ok(owner, 'add_supplier_item', {
      p_request_key: key(),
      p_supplier_id: created.supplier_id,
      p_item_id: 'ING-001',
      p_pack_description: 'Case',
      p_pack_base_qty: 10000,
      p_pack_cost_cents: 5200,
      p_lead_days: 3,
    });
    const [si] = await sql<{ procurement_lead_days: number; pack_cost_cents: string; cost_basis: string }>(
      `select procurement_lead_days, pack_cost_cents::text, cost_basis from public.supplier_items
        where supplier_id = $1 and item_id = 'ING-001' and archived_at is null`,
      [created.supplier_id],
    );
    expect(si).toEqual({ procurement_lead_days: 3, pack_cost_cents: '5200', cost_basis: 'quoted' });
    expect(
      await code(owner, 'add_supplier_item', {
        p_request_key: key(),
        p_supplier_id: created.supplier_id,
        p_item_id: 'ING-001',
        p_pack_description: 'Case',
        p_pack_base_qty: 10000,
        p_pack_cost_cents: 5200,
        p_lead_days: 3,
      }),
    ).toBe('validation:supplier_item_exists');
    expect(await code(owner, 'create_supplier', { p_request_key: key(), p_name: 'Ops Test Produce Co' })).toBe(
      'validation:supplier_exists',
    );
  });

  it('refuses managers and employees', async () => {
    expect(await code(await as('proManager'), 'create_supplier', { p_request_key: key(), p_name: 'Nope Co' })).toBe(
      'unauthorized',
    );
    expect(await code(await as('proEmployee'), 'create_supplier', { p_request_key: key(), p_name: 'Nope Co' })).toBe(
      'unauthorized',
    );
  });
});
