// Inventory turnover (0033, ADR 0054) on the DEMO database: the synthetic stock
// history ties out with the sales history and the opening stock, the report's COGS
// is the dashboard's COGS, and inventory cost data stays within each manager's
// locations. Read-only.
import { readFileSync } from 'node:fs';
import { describe, expect, inject, it } from 'vitest';
import { localStack, rpc, signIn, withDb } from '../helpers/stack';

const stack = localStack();
const creds = inject('demoCredentials');
const as = (id: string) => signIn(stack, creds[id]!.email, creds[id]!.password);

const method = JSON.parse(
  readFileSync(new URL('../../../data/demo/inventory_history_method.json', import.meta.url), 'utf8'),
) as {
  rows: number;
  summary_by_location_month: Array<{
    location_id: string;
    month: string;
    days: number;
    avg_inventory_cents: number;
    history_cogs_cents: number;
    turnover_in_period: number;
    days_on_hand: number;
  }>;
};

interface Metrics {
  days: number;
  days_with_inventory: number;
  bridged_days: number;
  avg_inventory_cents: number | null;
  cogs_cents: number;
  turnover: number | null;
  turnover_annualised: number | null;
  days_on_hand: number | null;
}
interface Report {
  source: string;
  data_label: string;
  total: Metrics;
  locations: Array<Metrics & { location_id: string }>;
  weeks: Array<Metrics & { week_from: string; week_to: string }>;
}

const lastDay = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y!, m!, 0)).toISOString().slice(0, 10);
};

describe('synthetic stock history (demo)', () => {
  it('is loaded, closes at the opening stock and its usage matches the history COGS', async () => {
    await withDb(stack.dbUrl, async (db) => {
      const { rows } = await db.query<{ n: number; first: string; last: string; mismatches: number; diff: string }>(
        `with h as (select * from public.historical_inventory_daily),
              opening as (select location_id, item_id, sum(quantity) qty from public.inventory_movements
                           where movement_type = 'opening' group by location_id, item_id)
         select (select count(*) from h)::int n, (select min(business_date)::text from h) first,
                (select max(business_date)::text from h) last,
                (select count(*) from h left join opening o using (location_id, item_id)
                  where h.business_date = '2026-10-31' and o.qty is distinct from h.closing_qty)::int mismatches,
                ((select sum(historical_cogs_cents) from public.historical_sales_orders)
                 - (select sum(usage_qty * unit_cost * 100) from h))::text diff`,
      );
      expect(rows[0]!.n).toBe(method.rows);
      expect(rows[0]!.first).toBe('2026-05-01');
      expect(rows[0]!.last).toBe('2026-10-31');
      expect(rows[0]!.mismatches).toBe(0);
      expect(Math.abs(Number(rows[0]!.diff))).toBeLessThan(16_501); // cent rounding, under a cent per line
    });
  });

  it('is immutable', async () => {
    await withDb(stack.dbUrl, async (db) => {
      await expect(
        db.query(`update public.historical_inventory_daily set closing_qty = closing_qty`),
      ).rejects.toThrow();
      await expect(db.query(`delete from public.historical_inventory_daily`)).rejects.toThrow();
    });
  });
});

describe('get_inventory_turnover', () => {
  it('history months match the published dataset summary', async () => {
    const owner = await as('DEMO-OWNER');
    for (const m of method.summary_by_location_month.filter((x) => x.month === '2026-07' || x.month === '2026-10')) {
      const r = await rpc(owner, 'get_inventory_turnover', {
        p_from: `${m.month}-01`,
        p_to: lastDay(m.month),
        p_location_ids: [m.location_id],
        p_source: 'historical',
      });
      expect(r.code).toBeNull();
      const loc = (r.data as Report).locations[0]!;
      expect(loc.days_with_inventory).toBe(m.days);
      expect(loc.avg_inventory_cents).toBe(m.avg_inventory_cents);
      expect(loc.cogs_cents).toBe(m.history_cogs_cents);
      expect(loc.turnover).toBeCloseTo(m.turnover_in_period, 2);
      expect(loc.days_on_hand).toBeCloseTo(m.days_on_hand, 1);
    }
  });

  it('uses the same COGS as the dashboard, for every source and location', async () => {
    const owner = await as('DEMO-OWNER');
    const range = (await rpc(owner, 'get_report_date_range', {})).data;
    for (const source of ['combined', 'operational', 'historical']) {
      const args = { p_from: '2026-05-01', p_to: range.today, p_source: source };
      const [t, s] = await Promise.all([
        rpc(owner, 'get_inventory_turnover', args),
        rpc(owner, 'get_sales_summary', args),
      ]);
      expect(t.code).toBeNull();
      const cogs = Object.fromEntries(
        (s.data.locations as Array<{ location_id: string; cogs_cents: number }>).map((l) => [
          l.location_id,
          l.cogs_cents,
        ]),
      );
      const report = t.data as Report;
      for (const l of report.locations)
        expect(l.cogs_cents, `${source} ${l.location_id}`).toBe(Number(cogs[l.location_id]));
      // The weeks add up to the period.
      const weekly = report.weeks.reduce((a, w) => a + w.cogs_cents, 0);
      expect(Math.abs(weekly - report.total.cogs_cents)).toBeLessThanOrEqual(report.weeks.length);
      expect(report.weeks.reduce((a, w) => a + w.days, 0)).toBe(report.total.days);
    }
  });

  it('combined covers every day from the history to today; operational only from the first stock movement', async () => {
    const owner = await as('DEMO-OWNER');
    const range = (await rpc(owner, 'get_report_date_range', {})).data;
    const args = { p_from: '2026-05-01', p_to: range.today };
    const combined = (await rpc(owner, 'get_inventory_turnover', { ...args, p_source: 'combined' })).data as Report;
    expect(combined.data_label).toMatch(/operational \+ historical/);
    expect(combined.total.days_with_inventory).toBe(combined.total.days);
    expect(combined.total.turnover).not.toBeNull();
    expect(combined.total.turnover_annualised).toBeGreaterThan(0);
    expect(combined.total.days_on_hand).toBeGreaterThan(0);
    for (const l of combined.locations) expect(l.days_with_inventory).toBe(l.days);

    const operational = (await rpc(owner, 'get_inventory_turnover', { ...args, p_source: 'operational' }))
      .data as Report;
    expect(operational.total.days_with_inventory).toBeLessThan(operational.total.days);
    expect(operational.total.turnover).toBeNull();
    expect(operational.total.avg_inventory_cents).toBeGreaterThan(0);
    expect(operational.total.bridged_days).toBe(0);
  });

  it('operational stock value today matches the stock value on the dashboard', async () => {
    const owner = await as('DEMO-OWNER');
    const today = (await rpc(owner, 'get_report_date_range', {})).data.today as string;
    const args = { p_from: today, p_to: today, p_source: 'operational' };
    const [t, s] = await Promise.all([
      rpc(owner, 'get_inventory_turnover', args),
      rpc(owner, 'get_sales_summary', args),
    ]);
    const value = Object.fromEntries(
      (s.data.locations as Array<{ location_id: string; inventory_value_cents: number }>).map((l) => [
        l.location_id,
        Number(l.inventory_value_cents),
      ]),
    );
    for (const l of (t.data as Report).locations) {
      // The ledger at movement cost vs the dashboard's quantity x weighted average: the same stock,
      // apart from average-cost rounding.
      const tolerance = Math.max(500, value[l.location_id]! * 0.02);
      expect(Math.abs(l.avg_inventory_cents! - value[l.location_id]!), l.location_id).toBeLessThanOrEqual(tolerance);
    }
  });

  it('managers see their own locations only; employees are refused', async () => {
    const args = { p_from: '2026-07-01', p_to: '2026-07-31', p_source: 'historical' };
    const manager = await as('DEMO-LOC-PRO-MAN-1');
    const own = await rpc(manager, 'get_inventory_turnover', args);
    expect(own.code).toBeNull();
    expect((own.data as Report).locations.map((l) => l.location_id)).toEqual(['LOC-PRO']);
    expect((await rpc(manager, 'get_inventory_turnover', { ...args, p_location_ids: ['LOC-SLC'] })).code).toBe(
      'unauthorized',
    );
    const employee = await as('DEMO-LOC-PRO-EMP-1');
    expect((await rpc(employee, 'get_inventory_turnover', args)).code).toBe('unauthorized');
  });

  it('rejects a bad period or source', async () => {
    const owner = await as('DEMO-OWNER');
    expect((await rpc(owner, 'get_inventory_turnover', { p_from: '2026-07-31', p_to: '2026-07-01' })).code).toBe(
      'validation:date_range',
    );
    expect(
      (await rpc(owner, 'get_inventory_turnover', { p_from: '2026-07-01', p_to: '2026-07-31', p_source: 'x' })).code,
    ).toBe('validation:source');
  });
});
