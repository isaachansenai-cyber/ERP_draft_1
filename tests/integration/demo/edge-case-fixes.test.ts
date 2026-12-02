// Fixes for the three riskiest edge cases (0034, ADR 0055), through the real API as
// demo users: the receiving price check, receipt corrections (stock, average cost,
// PO, invoice matching, limits, who may), reservations for later pickups, kitchen
// expiry warnings and count variance alerts. Uses Spanish Fork.
import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, inject, it } from 'vitest';
import { anonClient, localStack, rpc, signIn, withDb } from '../helpers/stack';

const stack = localStack();
const creds = inject('demoCredentials');
const as = (id: string) => signIn(stack, creds[id]!.email, creds[id]!.password);
const sql = <T>(text: string, params: unknown[] = []) =>
  withDb(stack.dbUrl, async (db) => (await db.query(text, params)).rows as T[]);

const SFO = 'LOC-SFO';
const MANAGER = 'DEMO-LOC-SFO-MAN-1';
const EMPLOYEE = 'DEMO-LOC-SFO-EMP-1';

async function chickenSupplierItem() {
  const [si] = await sql<{
    supplier_id: string;
    supplier_item_id: string;
    pack_base_qty: string;
    pack_cost_cents: string;
  }>(
    `select supplier_id, supplier_item_id, pack_base_qty::text, pack_cost_cents::text
       from public.supplier_items where item_id = 'ING-001' and is_primary and archived_at is null`,
  );
  return { ...si!, pack: Number(si!.pack_base_qty), cost: Number(si!.pack_cost_cents) };
}

/** A submitted PO for `packs` of chicken at Spanish Fork; returns its id, version and line. */
async function submittedPo(m: SupabaseClient, packs: number) {
  const si = await chickenSupplierItem();
  const created = await rpc(m, 'create_purchase_order', {
    p_request_key: randomUUID(),
    p_location_id: SFO,
    p_supplier_id: si.supplier_id,
    p_expected_date: null,
    p_lines: [{ supplier_item_id: si.supplier_item_id, packs }],
  });
  expect(created.code).toBeNull();
  const poId = created.data.po_id as string;
  expect(
    (await rpc(m, 'submit_purchase_order', { p_request_key: randomUUID(), p_po_id: poId, p_expected_version: 1 })).code,
  ).toBeNull();
  const [line] = await sql<{ po_line_id: string; version: number }>(
    `select l.po_line_id, p.version from public.purchase_order_lines l join public.purchase_orders p using (po_id) where po_id = $1`,
    [poId],
  );
  return { poId, poLineId: line!.po_line_id, version: line!.version, si };
}

const valuation = async () =>
  (
    await sql<{ avg: string; qty: string }>(
      `select avg_unit_cost::text avg, valued_qty::text qty from public.item_valuation where location_id = $1 and item_id = 'ING-001'`,
      [SFO],
    )
  )[0]!;

const today = async () => (await sql<{ d: string }>(`select private.business_date()::text d`))[0]!.d;
const plusDays = (iso: string, n: number) =>
  new Date(Date.parse(`${iso}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

describe('receiving price check (edge case 2a)', () => {
  it('a pack cost far from the PO needs an explicit acknowledgement, recorded in the audit log', async () => {
    const m = await as(MANAGER);
    const po = await submittedPo(m, 1);
    const line = { po_line_id: po.poLineId, packs: 1, pack_cost_cents: po.si.cost * 10 };
    const refused = await rpc(m, 'receive_purchase_order', {
      p_request_key: randomUUID(),
      p_po_id: po.poId,
      p_expected_version: po.version,
      p_packing_slip_ref: null,
      p_lines: [line],
    });
    expect(refused.code).toBe('validation:price_check_requires_acknowledgement');
    // Within 50%: no acknowledgement needed.
    const close = await submittedPo(m, 1);
    const ok = await rpc(m, 'receive_purchase_order', {
      p_request_key: randomUUID(),
      p_po_id: close.poId,
      p_expected_version: close.version,
      p_packing_slip_ref: null,
      p_lines: [{ po_line_id: close.poLineId, packs: 1, pack_cost_cents: Math.round(close.si.cost * 1.4) }],
    });
    expect(ok.code).toBeNull();
    expect(ok.data.price_check_acknowledged).toBe(false);
    // Acknowledged: posts and says so in the audit log.
    const acked = await rpc(m, 'receive_purchase_order', {
      p_request_key: randomUUID(),
      p_po_id: po.poId,
      p_expected_version: po.version,
      p_packing_slip_ref: null,
      p_lines: [line],
      p_acknowledge_price_check: true,
    });
    expect(acked.code).toBeNull();
    const [audit] = await sql<{ ack: string }>(
      `select after_data ->> 'price_check_acknowledged' ack from public.audit_log
        where action = 'receipt.post' and object_id = $1`,
      [acked.data.receipt_id],
    );
    expect(audit!.ack).toBe('true');
  });
});

describe('receipt correction (edge case 2b)', () => {
  it('a mistyped cost and pack count are corrected: stock, average cost, PO and invoice matching follow', async () => {
    const m = await as(MANAGER);
    const before = await valuation();
    const po = await submittedPo(m, 2);
    const received = await rpc(m, 'receive_purchase_order', {
      p_request_key: randomUUID(),
      p_po_id: po.poId,
      p_expected_version: po.version,
      p_packing_slip_ref: null,
      p_lines: [{ po_line_id: po.poLineId, packs: 2, pack_cost_cents: po.si.cost * 10 }],
      p_acknowledge_price_check: true,
    });
    expect(received.code).toBeNull();
    const bad = await valuation();
    expect(Number(bad.avg)).toBeGreaterThan(Number(before.avg));
    const [rl] = await sql<{ receipt_line_id: string; lot_id: string }>(
      `select l.receipt_line_id, l.lot_id from public.receipt_lines l where l.receipt_id = $1`,
      [received.data.receipt_id],
    );

    // Not an employee, not another location's manager, not without a note.
    const fix = { p_receipt_line_id: rl!.receipt_line_id, p_packs: 1, p_pack_cost_cents: po.si.cost };
    expect(
      (await rpc(await as(EMPLOYEE), 'correct_receipt_line', { ...fix, p_request_key: randomUUID(), p_note: 'typo' }))
        .code,
    ).toBe('unauthorized');
    expect(
      (
        await rpc(await as('DEMO-LOC-SLC-MAN-1'), 'correct_receipt_line', {
          ...fix,
          p_request_key: randomUUID(),
          p_note: 'typo',
        })
      ).code,
    ).toBe('unauthorized');
    expect((await rpc(m, 'correct_receipt_line', { ...fix, p_request_key: randomUUID() })).code).toBe(
      'validation:note_required',
    );

    const key = randomUUID();
    const corrected = await rpc(m, 'correct_receipt_line', {
      ...fix,
      p_request_key: key,
      p_note: 'Pack cost typed with an extra zero; one case went back',
    });
    expect(corrected.code).toBeNull();
    // Retried with the same key: same result, nothing posted twice.
    const again = await rpc(m, 'correct_receipt_line', { ...fix, p_request_key: key, p_note: 'retry' });
    expect(again.data.correction_id).toBe(corrected.data.correction_id);

    const after = await valuation();
    // As if one pack had been received at the PO price in the first place: the stock
    // before the receipt, blended with that pack (earlier tests may have moved the average).
    const expectedAvg =
      (Number(before.qty) * Number(before.avg) + po.si.cost / 100) / (Number(before.qty) + po.si.pack);
    expect(Number(after.avg)).toBeCloseTo(expectedAvg, 5);
    expect(Number(after.qty) - Number(before.qty)).toBeCloseTo(po.si.pack, 6);
    const [lot] = await sql<{ on_hand: string }>(
      `select on_hand::text from public.stock_balances where lot_id = $1 and condition = 'sellable'`,
      [rl!.lot_id],
    );
    expect(Number(lot!.on_hand)).toBeCloseTo(po.si.pack, 6);
    const [pol] = await sql<{ received_packs: string; status: string }>(
      `select l.received_packs::text, p.status from public.purchase_order_lines l join public.purchase_orders p using (po_id)
        where l.po_line_id = $1`,
      [po.poLineId],
    );
    expect(Number(pol!.received_packs)).toBe(1);
    expect(pol!.status).toBe('partially_received');
    // The stock ledger and the valuation table still agree for the item.
    const [v] = await sql<{ ledger: string; valued: string }>(
      `select (select sum(extended_cost) from public.inventory_movements
                where location_id = $1 and item_id = 'ING-001' and condition = 'sellable')::text ledger,
              (select valued_qty * avg_unit_cost from public.item_valuation where location_id = $1 and item_id = 'ING-001')::text valued`,
      [SFO],
    );
    expect(Math.abs(Number(v!.ledger) - Number(v!.valued))).toBeLessThan(0.05);
    // Invoice matching uses the corrected figures.
    const matchable = await rpc(m, 'get_matchable_receipt_lines', {
      p_location_id: SFO,
      p_supplier_id: po.si.supplier_id,
    });
    const ml = (
      matchable.data as Array<{ receipt_line_id: string; base_quantity: string; unit_cost: string; corrected: boolean }>
    ).find((x) => x.receipt_line_id === rl!.receipt_line_id)!;
    expect(Number(ml.base_quantity)).toBe(po.si.pack);
    expect(Number(ml.unit_cost)).toBeCloseTo(po.si.cost / 100 / po.si.pack, 8);
    expect(ml.corrected).toBe(true);
    // The PO view shows the history; the original receipt line is unchanged.
    const view = await rpc(m, 'get_po_receipt_lines', { p_po_id: po.poId });
    expect(view.data[0].corrections).toHaveLength(1);
    expect(Number(view.data[0].received_base_quantity)).toBe(2 * po.si.pack);
  });
});

describe('reserved lots and expiry (edge case 3)', () => {
  it('a lot good only until tomorrow: used first today, skipped for later pickups, flagged in the kitchen', async () => {
    const m = await as(MANAGER);
    const day = await today();
    const tomorrow = plusDays(day, 1);
    const po = await submittedPo(m, 1);
    const received = await rpc(m, 'receive_purchase_order', {
      p_request_key: randomUUID(),
      p_po_id: po.poId,
      p_expected_version: po.version,
      p_packing_slip_ref: null,
      p_lines: [{ po_line_id: po.poLineId, packs: 1, use_by_date: tomorrow }],
    });
    expect(received.code).toBeNull();
    const [rl] = await sql<{ receipt_line_id: string; lot_id: string }>(
      `select receipt_line_id, lot_id from public.receipt_lines where receipt_id = $1`,
      [received.data.receipt_id],
    );

    // Today's POS order takes the earliest-expiring lot first (FEFO, unchanged).
    const e = await as(EMPLOYEE);
    const pos = await rpc(e, 'accept_order', {
      p_request_key: randomUUID(),
      p_location_id: SFO,
      p_lines: [{ item_id: 'FG-001', quantity: 1 }],
    });
    expect(pos.code).toBeNull();
    const [took] = await sql<{ qty: string }>(
      `select coalesce(sum(quantity), 0)::text qty from public.reservation_allocations where order_id = $1 and lot_id = $2`,
      [pos.data.order_id, rl!.lot_id],
    );
    expect(Number(took!.qty)).toBeGreaterThan(0);

    // The kitchen sees it expires tomorrow.
    const warnings = await rpc(e, 'get_expiry_warnings', { p_location_id: SFO });
    expect(warnings.code).toBeNull();
    const w = (
      warnings.data.orders as Array<{ order_id: string; items: Array<{ item_id: string; use_by_date: string }> }>
    ).find((o) => o.order_id === pos.data.order_id);
    expect(w?.items).toEqual(
      expect.arrayContaining([expect.objectContaining({ item_id: 'ING-001', use_by_date: tomorrow })]),
    );
    expect((await rpc(await as('DEMO-LOC-SLC-MAN-1'), 'get_expiry_warnings', { p_location_id: SFO })).code).toBe(
      'unauthorized',
    );

    // A correction may not take back stock reserved for that order.
    const tooMuch = await rpc(m, 'correct_receipt_line', {
      p_request_key: randomUUID(),
      p_receipt_line_id: rl!.receipt_line_id,
      p_packs: 0.000001,
      p_note: 'test',
    });
    expect(tooMuch.code).toBe('validation:correction_exceeds_remaining');

    // A website order for a day after tomorrow never reserves that lot.
    const v = await anonClient(stack);
    const slots = await rpc(v, 'web_get_pickup_slots', {
      p_location_id: SFO,
      p_lines: [{ item_id: 'FG-001', quantity: 1 }],
    });
    expect(slots.code).toBeNull();
    const later = (slots.data.slots as Array<{ pickup_at: string; available: boolean }>).find((s) => {
      const local = new Date(s.pickup_at).toLocaleDateString('en-CA', { timeZone: 'America/Denver' });
      return s.available && local >= plusDays(day, 2);
    });
    expect(later, 'an open pickup slot two or more days ahead').toBeTruthy();
    const web = await rpc(v, 'web_place_order', {
      p_request_key: randomUUID(),
      p_location_id: SFO,
      p_lines: [{ item_id: 'FG-001', quantity: 1 }],
      p_contact: { name: 'Later Pickup', phone: '801-555-7788', email: 'later@example.com' },
      p_pickup_at: later!.pickup_at,
    });
    expect(web.code).toBeNull();
    const [webOrder] = await sql<{ order_id: string }>(
      `select order_id from public.orders where pickup_code = $1 and location_id = $2`,
      [web.data.pickup_code, SFO],
    );
    const [soon] = await sql<{ n: number }>(
      `select count(*)::int n from public.reservation_allocations a join public.lots l using (lot_id)
        where a.order_id = $1 and l.use_by_date is not null and l.use_by_date < private.order_due_date($1)`,
      [webOrder!.order_id],
    );
    expect(soon!.n).toBe(0);
  });
});

describe('count variance alerts (edge case 1)', () => {
  it('a count 20% under the system quantity is listed for managers, never for employees', async () => {
    const m = await as(MANAGER);
    const started = await rpc(m, 'start_stock_count', {
      p_request_key: randomUUID(),
      p_location_id: SFO,
      p_item_ids: ['ING-002'],
    });
    expect(started.code).toBeNull();
    const countId = started.data.count_id as string;
    const lines = await sql<{ lot_id: string; condition: string; expected: string }>(
      `select lot_id, condition, expected_qty::text expected from public.stock_count_lines where count_id = $1`,
      [countId],
    );
    const [c] = await sql<{ version: number }>(`select version from public.stock_counts where count_id = $1`, [
      countId,
    ]);
    const posted = await rpc(m, 'post_stock_count', {
      p_request_key: randomUUID(),
      p_count_id: countId,
      p_expected_version: c!.version,
      p_counts: lines.map((l) => ({
        lot_id: l.lot_id,
        condition: l.condition,
        counted_qty: (Number(l.expected) * 0.8).toFixed(3),
      })),
      p_reason_code: 'COUNT_VARIANCE',
      p_note: 'spot check',
    });
    expect(posted.code).toBeNull();
    const alerts = await rpc(m, 'get_count_variance_alerts', { p_location_id: SFO });
    expect(alerts.code).toBeNull();
    const a = (alerts.data.alerts as Array<{ item_id: string; variance_pct: number; count_id: string }>).find(
      (x) => x.count_id === countId,
    );
    expect(a?.item_id).toBe('ING-002');
    expect(a?.variance_pct).toBeCloseTo(-20, 0);
    expect((await rpc(await as(EMPLOYEE), 'get_count_variance_alerts', { p_location_id: SFO })).code).toBe(
      'unauthorized',
    );
    expect((await rpc(await as('DEMO-LOC-SLC-MAN-1'), 'get_count_variance_alerts', { p_location_id: SFO })).code).toBe(
      'unauthorized',
    );
    // The owner sees every location by default.
    const owner = await rpc(await as('DEMO-OWNER'), 'get_count_variance_alerts', {});
    expect((owner.data.alerts as Array<{ count_id: string }>).some((x) => x.count_id === countId)).toBe(true);
  });
});
