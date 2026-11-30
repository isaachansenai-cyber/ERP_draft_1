// ADR 0049: in the demo, reports default to operational + synthetic history
// ("combined"). Combined figures must equal the two existing sources added up.
import { describe, expect, inject, it } from 'vitest';
import { localStack, rpc, signIn } from '../helpers/stack';

const stack = localStack();
const creds = inject('demoCredentials');
const as = (id: string) => signIn(stack, creds[id]!.email, creds[id]!.password);

type Row = Record<string, number | null | string | object>;
const byLoc = (rows: Row[]) => Object.fromEntries(rows.map((r) => [r.location_id as string, r]));

describe('combined data source (demo)', () => {
  it('the report date range starts at the synthetic history; employees are refused', async () => {
    const owner = await as('DEMO-OWNER');
    const r = await rpc(owner, 'get_report_date_range', {});
    expect(r.code).toBeNull();
    expect(r.data.history_first_date).toBe('2026-05-01');
    expect(r.data.history_last_date).toBe('2026-10-31');
    expect(r.data.first_date <= r.data.history_first_date).toBe(true);
    const e = await as('DEMO-LOC-PRO-EMP-1');
    expect((await rpc(e, 'get_report_date_range', {})).code).toBe('unauthorized');
  });

  it('sales summary: counts and money are operational + historical; stock and payables are operational', async () => {
    const owner = await as('DEMO-OWNER');
    const range = (await rpc(owner, 'get_report_date_range', {})).data;
    const args = { p_from: range.history_first_date, p_to: range.today };
    const [c, o, h] = await Promise.all([
      rpc(owner, 'get_sales_summary', { ...args, p_source: 'combined' }),
      rpc(owner, 'get_sales_summary', { ...args, p_source: 'operational' }),
      rpc(owner, 'get_sales_summary', { ...args, p_source: 'historical' }),
    ]);
    expect(c.code).toBeNull();
    expect(c.data.source).toBe('combined');
    expect(c.data.data_label).toMatch(/operational \+ historical/);
    const co = byLoc(c.data.locations);
    const op = byLoc(o.data.locations);
    const hi = byLoc(h.data.locations);
    expect(Object.keys(co).sort()).toEqual(Object.keys(op).sort());
    for (const id of Object.keys(co)) {
      for (const key of ['completed_orders', 'gross_sales_cents', 'net_sales_cents', 'tax_cents', 'cogs_cents']) {
        expect(co[id]![key], `${id} ${key}`).toBe(Number(op[id]![key]) + Number(hi[id]![key]));
      }
      expect(Number(hi[id]!.completed_orders)).toBeGreaterThan(0);
      expect(co[id]!.inventory_value_cents).toBe(op[id]!.inventory_value_cents);
      expect(co[id]!.supplier_outstanding_cents).toBe(op[id]!.supplier_outstanding_cents);
      expect(co[id]!.average_fulfillment_minutes).toBe(op[id]!.average_fulfillment_minutes);
      expect(co[id]!.average_order_value_cents).toBe(
        Math.round(Number(co[id]!.net_sales_cents) / Number(co[id]!.completed_orders)),
      );
    }
  });

  it('a manager still sees only summary totals for other locations', async () => {
    const m = await as('DEMO-LOC-PRO-MAN-1');
    const range = (await rpc(m, 'get_report_date_range', {})).data;
    const c = await rpc(m, 'get_sales_summary', {
      p_from: range.history_first_date,
      p_to: range.today,
      p_source: 'combined',
    });
    expect(c.code).toBeNull();
    const slc = byLoc(c.data.locations)['LOC-SLC']!;
    expect(slc.access).toBe('summary');
    expect(Object.keys(slc).sort()).toEqual(
      ['access', 'completed_orders', 'location_id', 'location_name', 'net_sales_cents'].sort(),
    );
  });

  it('planning reads accept the combined source and label it', async () => {
    const m = await as('DEMO-LOC-PRO-MAN-1');
    const f = await rpc(m, 'get_demand_forecast', { p_location_id: 'LOC-PRO', p_days: 3, p_source: 'combined' });
    expect(f.code).toBeNull();
    expect(f.data.data_label).toBe('demo operational + historical (synthetic)');
    expect(f.data.history.first_date <= '2026-05-01').toBe(true);
    const e = await rpc(m, 'get_eoq_inputs', { p_location_id: 'LOC-PRO', p_item_id: 'ING-001', p_source: 'combined' });
    expect(e.code).toBeNull();
    const hist = await rpc(m, 'get_eoq_inputs', {
      p_location_id: 'LOC-PRO',
      p_item_id: 'ING-001',
      p_source: 'historical',
    });
    expect(Number(e.data.fulfilled_use)).toBeGreaterThanOrEqual(Number(hist.data.fulfilled_use));
    const p = await rpc(m, 'get_replenishment_plan', { p_location_id: 'LOC-PRO', p_source: 'combined' });
    expect(p.code).toBeNull();
  });
});
