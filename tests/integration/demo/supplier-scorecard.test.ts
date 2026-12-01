// Supplier scorecard and demo PO history (0032), and the weekly inventory
// review. DEMO database; read-only apart from one review record.
import { describe, expect, inject, it } from 'vitest';
import { localStack, rpc, signIn, withDb } from '../helpers/stack';

const stack = localStack();
const creds = inject('demoCredentials');
const as = (id: string) => signIn(stack, creds[id]!.email, creds[id]!.password);

interface Row {
  supplier_id: string;
  orders: number;
  on_time_pct: string | null;
  fill_rate_pct: string | null;
  avg_actual_lead_days: string | null;
  avg_quoted_lead_days: string | null;
  owed_cents: number;
  score: string | null;
  rating: string;
}

describe('supplier scorecard (computed from PO history)', () => {
  it('the demo has six months of PO history for the suppliers with packs', async () => {
    await withDb(stack.dbUrl, async (db) => {
      const { rows } = await db.query<{ n: number; bad_dates: number; first: string; suppliers: number }>(
        `select count(*)::int n,
                count(*) filter (where received_date < order_date or expected_date < order_date)::int bad_dates,
                min(order_date)::text first,
                count(distinct supplier_id)::int suppliers
           from public.historical_purchase_orders`,
      );
      expect(rows[0]!.n).toBeGreaterThan(500);
      expect(rows[0]!.bad_dates).toBe(0);
      expect(rows[0]!.first).toBe('2026-05-01');
      expect(rows[0]!.suppliers).toBeGreaterThanOrEqual(10);
    });
  });

  it('scores every supplier for the owner, with keep, watch and replace all present', async () => {
    const r = await rpc(await as('DEMO-OWNER'), 'get_supplier_scorecard', {});
    expect(r.code).toBeNull();
    const rows = (r.data as { suppliers: Row[] }).suppliers;
    expect(rows.length).toBeGreaterThanOrEqual(15);
    for (const row of rows.filter((x) => x.orders >= 3)) {
      for (const v of [row.on_time_pct, row.fill_rate_pct, row.score]) {
        expect(Number(v)).toBeGreaterThanOrEqual(0);
        expect(Number(v)).toBeLessThanOrEqual(100);
      }
      expect(Number(row.avg_actual_lead_days)).toBeGreaterThan(0);
    }
    const ratings = new Set(rows.map((x) => x.rating));
    expect(ratings.has('keep') && ratings.has('watch') && ratings.has('replace')).toBe(true);
  });

  it('a manager sees only their own location; employees are refused', async () => {
    const owner = (await rpc(await as('DEMO-OWNER'), 'get_supplier_scorecard', {})).data as { suppliers: Row[] };
    const mgr = (await rpc(await as('DEMO-LOC-PRO-MAN-1'), 'get_supplier_scorecard', {})).data as { suppliers: Row[] };
    const sum = (rows: Row[]) => rows.reduce((a, x) => a + x.orders, 0);
    expect(sum(mgr.suppliers)).toBeGreaterThan(0);
    expect(sum(mgr.suppliers)).toBeLessThan(sum(owner.suppliers));
    expect((await rpc(await as('DEMO-LOC-PRO-EMP-1'), 'get_supplier_scorecard', {})).code).toBe('unauthorized');
  });
});

describe('weekly inventory review', () => {
  it('a manager records a review and the next one is due in 7 days', async () => {
    const mgr = await as('DEMO-LOC-PRO-MAN-1');
    const rec = await rpc(mgr, 'record_inventory_review', {
      p_request_key: crypto.randomUUID(),
      p_location_id: 'LOC-PRO',
      p_note: 'Walk-in checked',
    });
    expect(rec.code).toBeNull();
    const st = (await rpc(mgr, 'get_inventory_review_status', { p_location_id: 'LOC-PRO' })).data as {
      today: string;
      last_review_date: string;
      next_due_date: string;
      overdue: boolean;
    };
    expect(st.last_review_date).toBe(st.today);
    expect(st.overdue).toBe(false);
    expect(Date.parse(st.next_due_date) - Date.parse(st.last_review_date)).toBe(7 * 86_400_000);
    expect(
      (
        await rpc(await as('DEMO-LOC-PRO-EMP-1'), 'record_inventory_review', {
          p_request_key: crypto.randomUUID(),
          p_location_id: 'LOC-PRO',
        })
      ).code,
    ).toBe('unauthorized');
  });
});
