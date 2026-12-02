// Production report (rubric #6), managers and owner. The restaurant makes every dish to order, so each
// kitchen order is a production run: kitchen Start issues the recipe's ingredients (the BOM) and records
// the rolled-up ingredient cost; Ready is the finish. Everything here is read from stored records:
// quantity started (dishes the kitchen started), scrapped (orders cancelled after cooking started, with
// their reason code), reworked (meals remade for a quality reason, with its reason code) and completed
// good (started - scrapped - reworked), plus start and finish times. Read-only; no database change.
import { useQuery } from '@tanstack/react-query';
import type { SupabaseClient } from '@supabase/supabase-js';
import { useState } from 'react';
import { useAuth } from '../auth/AuthContext';
import { Empty, Field, inputClass, Loading, Notice, QueryError, ScrollRegion } from '../components/ui';
import { formatCents, formatDateTime } from '../lib/format';
import { supabase } from '../lib/supabase';

// Remake tables are not in the generated types yet; these reads go through the untyped client.
const db = supabase as unknown as SupabaseClient;

const DAY_MS = 86_400_000;
const daysBefore = (isoDate: string, days: number) =>
  new Date(Date.parse(`${isoDate}T00:00:00Z`) - days * DAY_MS).toISOString().slice(0, 10);
const nextDay = (isoDate: string) => new Date(Date.parse(`${isoDate}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);

interface OrderRow {
  order_id: string;
  order_number: string;
  business_date: string;
  status: string;
  revision: number;
  started_at: string | null;
  ready_at: string | null;
  order_lines: Array<{
    revision: number;
    item_id: string;
    item_type: string;
    quantity: number;
    items: { name: string } | null;
  }>;
  order_issue_costs: Array<{ issued_cost: string | number; purpose: string }>;
  order_cancellation_waste: { reason_code: string } | Array<{ reason_code: string }> | null;
}

interface RemakeRow {
  remake_id: string;
  original_order_id: string;
  remake_order_id: string | null;
  reason_code: string;
  recorded_at: string;
  meal_remake_lines: Array<{ item_id: string; quantity: number }>;
}

interface Run {
  orderId: string;
  orderNumber: string;
  dishes: string;
  started: number;
  scrapped: number;
  reworked: number;
  good: number;
  reasons: string[];
  isRemake: boolean;
  startedAt: string;
  finishedAt: string | null;
  minutes: number | null;
  costCents: number;
}

interface DishTotals {
  name: string;
  started: number;
  scrapped: number;
  reworked: number;
  good: number;
  minutes: number[];
}

const reasonLabel = (code: string) => code.replace(/_/g, ' ').toLowerCase();
const pct = (n: number, d: number) => (d > 0 ? `${((n / d) * 100).toFixed(1)}%` : '—');

function waste(o: OrderRow): { reason_code: string } | null {
  const w = o.order_cancellation_waste;
  if (!w) return null;
  return Array.isArray(w) ? (w[0] ?? null) : w;
}

function buildReport(orders: OrderRow[], remakes: RemakeRow[]) {
  const remadeOrderIds = new Set(remakes.map((r) => r.remake_order_id).filter((x): x is string => Boolean(x)));
  // Quality rework is charged to the run that failed (the original order).
  const reworkByOrder = new Map<string, Map<string, { qty: number; reasons: Set<string> }>>();
  for (const r of remakes) {
    const byItem = reworkByOrder.get(r.original_order_id) ?? new Map<string, { qty: number; reasons: Set<string> }>();
    for (const l of r.meal_remake_lines) {
      const cur = byItem.get(l.item_id) ?? { qty: 0, reasons: new Set<string>() };
      cur.qty += Number(l.quantity);
      cur.reasons.add(r.reason_code);
      byItem.set(l.item_id, cur);
    }
    reworkByOrder.set(r.original_order_id, byItem);
  }

  const runs: Run[] = [];
  const dishes = new Map<string, DishTotals>();
  for (const o of orders) {
    if (!o.started_at) continue;
    const lines = o.order_lines.filter((l) => l.revision === o.revision && l.item_type === 'finished_dish');
    if (lines.length === 0) continue;
    const scrap = waste(o);
    const rework = reworkByOrder.get(o.order_id);
    const minutes = o.ready_at
      ? Math.max(0, Math.round((Date.parse(o.ready_at) - Date.parse(o.started_at)) / 60_000))
      : null;
    let started = 0;
    let scrapped = 0;
    let reworked = 0;
    const reasons = new Set<string>();
    if (scrap) reasons.add(scrap.reason_code);
    for (const l of lines) {
      const qty = Number(l.quantity);
      const s = scrap ? qty : 0;
      const rw = scrap ? 0 : Math.min(qty, rework?.get(l.item_id)?.qty ?? 0);
      rework?.get(l.item_id)?.reasons.forEach((x) => reasons.add(x));
      started += qty;
      scrapped += s;
      reworked += rw;
      const name = l.items?.name ?? l.item_id;
      const d = dishes.get(l.item_id) ?? { name, started: 0, scrapped: 0, reworked: 0, good: 0, minutes: [] };
      d.started += qty;
      d.scrapped += s;
      d.reworked += rw;
      d.good += qty - s - rw;
      if (minutes !== null && !scrap) d.minutes.push(minutes);
      dishes.set(l.item_id, d);
    }
    // issued_cost is stored in dollars (as the dashboard's COGS is); the report works in cents.
    const cost =
      o.order_issue_costs.filter((c) => c.purpose === 'kitchen').reduce((a, c) => a + Number(c.issued_cost), 0) * 100;
    runs.push({
      orderId: o.order_id,
      orderNumber: o.order_number,
      dishes: lines.map((l) => `${l.quantity} × ${l.items?.name ?? l.item_id}`).join(', '),
      started,
      scrapped,
      reworked,
      good: started - scrapped - reworked,
      reasons: [...reasons],
      isRemake: remadeOrderIds.has(o.order_id),
      startedAt: o.started_at,
      finishedAt: scrap ? null : o.ready_at,
      minutes: scrap ? null : minutes,
      costCents: Math.round(cost),
    });
  }
  runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const t = runs.reduce(
    (a, r) => ({
      started: a.started + r.started,
      scrapped: a.scrapped + r.scrapped,
      reworked: a.reworked + r.reworked,
      good: a.good + r.good,
      cost: a.cost + r.costCents,
    }),
    { started: 0, scrapped: 0, reworked: 0, good: 0, cost: 0 },
  );
  const timed = runs.filter((r) => r.minutes !== null).map((r) => r.minutes!);
  const avgMinutes = timed.length ? timed.reduce((a, m) => a + m, 0) / timed.length : null;
  return {
    runs,
    totals: t,
    avgMinutes,
    dishes: [...dishes.values()].sort((a, b) => b.started - a.started),
  };
}

export function ProductionPage() {
  const { context, selectedLocation } = useAuth();
  const today = context?.business_date ?? new Date().toISOString().slice(0, 10);
  const [from, setFrom] = useState(daysBefore(today, 29));
  const [to, setTo] = useState(today);
  const locationId = selectedLocation?.location_id ?? '';

  const report = useQuery({
    queryKey: ['production-report', locationId, from, to],
    enabled: Boolean(locationId && from && to),
    refetchInterval: 60_000,
    queryFn: async () => {
      const orders = await db
        .from('orders')
        .select(
          'order_id, order_number, business_date, status, revision, started_at, ready_at, order_lines(revision, item_id, item_type, quantity, items!order_lines_item_id_is_sellable_fkey(name)), order_issue_costs(issued_cost, purpose), order_cancellation_waste(reason_code)',
        )
        .eq('location_id', locationId)
        .not('started_at', 'is', null)
        .gte('business_date', from)
        .lte('business_date', to)
        .order('started_at', { ascending: false })
        .limit(2000);
      if (orders.error) throw orders.error;
      const remakes = await db
        .from('meal_remakes')
        .select(
          'remake_id, original_order_id, remake_order_id, reason_code, recorded_at, meal_remake_lines(item_id, quantity)',
        )
        .eq('location_id', locationId)
        .gte('recorded_at', `${from}T00:00:00Z`)
        .lt('recorded_at', `${nextDay(to)}T12:00:00Z`)
        .limit(2000);
      if (remakes.error) throw remakes.error;
      return buildReport((orders.data ?? []) as unknown as OrderRow[], (remakes.data ?? []) as unknown as RemakeRow[]);
    },
  });

  return (
    <section aria-labelledby="production-heading" className="flex flex-col gap-4">
      <h1 id="production-heading" className="text-2xl font-bold">
        Production report
      </h1>
      <Notice tone="info" title="How production works here">
        We make every dish to order, so each kitchen order is a production run (work order) for that dish, quantity and
        location. Pressing <strong>Start</strong> in the Kitchen issues the order: it uses up the ingredients in the
        dish&rsquo;s recipe (our bill of material) and records their cost, which is the rolled-up cost of the dish.{' '}
        <strong>Ready</strong> completes it. Because the dish is made for a waiting customer, the finished good goes
        straight to the customer instead of into stock, so we report its rolled-up cost here rather than holding it in
        inventory. Scrap = orders cancelled after cooking started; rework = meals remade for a quality problem. Both
        carry a reason code.
      </Notice>
      <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => e.preventDefault()}>
        <Field label="From" htmlFor="prod-from">
          <input
            id="prod-from"
            type="date"
            className={inputClass}
            value={from}
            onChange={(e) => setFrom(e.target.value)}
          />
        </Field>
        <Field label="To" htmlFor="prod-to">
          <input id="prod-to" type="date" className={inputClass} value={to} onChange={(e) => setTo(e.target.value)} />
        </Field>
        <p className="pb-2 text-sm text-slate-700">Location: {selectedLocation?.location_name ?? '—'}</p>
      </form>

      {report.isPending ? (
        <Loading label="Building the production report…" />
      ) : report.error ? (
        <QueryError error={report.error} onRetry={() => void report.refetch()} />
      ) : report.data.runs.length === 0 ? (
        <Empty>No production runs in these dates. Start an order in the Kitchen and it shows here.</Empty>
      ) : (
        <ProductionReport data={report.data} />
      )}
    </section>
  );
}

function ProductionReport({ data }: { data: ReturnType<typeof buildReport> }) {
  const t = data.totals;
  const metrics = [
    { label: 'Dishes started', value: String(t.started), note: `${data.runs.length} production runs` },
    { label: 'Completed good', value: String(t.good), note: 'started − scrapped − reworked' },
    { label: 'First-pass yield', value: pct(t.good, t.started), note: 'good the first time ÷ started' },
    { label: 'Scrap rate', value: pct(t.scrapped, t.started), note: `${t.scrapped} cancelled after start` },
    { label: 'Rework rate', value: pct(t.reworked, t.started), note: `${t.reworked} remade for quality` },
    {
      label: 'Average prep time',
      value: data.avgMinutes === null ? '—' : `${data.avgMinutes.toFixed(1)} min`,
      note: 'kitchen Start → Ready',
    },
    {
      label: 'Average rolled-up cost',
      value: t.started > 0 ? formatCents(Math.round(t.cost / t.started)) : '—',
      note: 'ingredient cost per dish',
    },
  ];
  return (
    <div className="flex flex-col gap-4" data-testid="production-report">
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4" data-testid="production-metrics">
        {metrics.map((m) => (
          <div key={m.label} className="rounded-md border border-slate-300 bg-white p-3">
            <dt className="text-xs text-slate-700">{m.label}</dt>
            <dd className="text-xl font-bold text-charcoal">{m.value}</dd>
            <dd className="text-xs text-slate-700">{m.note}</dd>
          </div>
        ))}
      </dl>

      <section aria-labelledby="prod-dishes-heading">
        <h2 id="prod-dishes-heading" className="text-lg font-semibold">
          By dish
        </h2>
        <ScrollRegion label="Production by dish">
          <table className="w-full border-collapse bg-white text-sm">
            <thead>
              <tr className="border-b border-slate-400 text-left">
                <th scope="col" className="p-2">
                  Dish
                </th>
                <th scope="col" className="p-2">
                  Started
                </th>
                <th scope="col" className="p-2">
                  Completed good
                </th>
                <th scope="col" className="p-2">
                  Scrapped
                </th>
                <th scope="col" className="p-2">
                  Reworked
                </th>
                <th scope="col" className="p-2">
                  First-pass yield
                </th>
                <th scope="col" className="p-2">
                  Avg prep (min)
                </th>
              </tr>
            </thead>
            <tbody>
              {data.dishes.map((d) => (
                <tr key={d.name} className="border-b border-slate-200">
                  <th scope="row" className="p-2 text-left font-semibold">
                    {d.name}
                  </th>
                  <td className="p-2">{d.started}</td>
                  <td className="p-2">{d.good}</td>
                  <td className="p-2">{d.scrapped}</td>
                  <td className="p-2">{d.reworked}</td>
                  <td className="p-2">{pct(d.good, d.started)}</td>
                  <td className="p-2">
                    {d.minutes.length ? (d.minutes.reduce((a, m) => a + m, 0) / d.minutes.length).toFixed(1) : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </ScrollRegion>
      </section>

      <section aria-labelledby="prod-runs-heading">
        <h2 id="prod-runs-heading" className="text-lg font-semibold">
          Production runs (newest first)
        </h2>
        <ScrollRegion label="Production runs">
          <table className="w-full border-collapse bg-white text-sm">
            <thead>
              <tr className="border-b border-slate-400 text-left">
                <th scope="col" className="p-2">
                  Order
                </th>
                <th scope="col" className="p-2">
                  Dishes
                </th>
                <th scope="col" className="p-2">
                  Started
                </th>
                <th scope="col" className="p-2">
                  Finished
                </th>
                <th scope="col" className="p-2">
                  Qty started · good · scrapped · reworked
                </th>
                <th scope="col" className="p-2">
                  Reason code
                </th>
                <th scope="col" className="p-2">
                  Rolled-up cost
                </th>
              </tr>
            </thead>
            <tbody>
              {data.runs.map((r) => (
                <tr key={r.orderId} className="border-b border-slate-200">
                  <th scope="row" className="p-2 text-left font-mono font-normal">
                    {r.orderNumber}
                    {r.isRemake ? <span className="block font-sans text-xs text-slate-700">remake run</span> : null}
                  </th>
                  <td className="p-2">{r.dishes}</td>
                  <td className="p-2">{formatDateTime(r.startedAt)}</td>
                  <td className="p-2">
                    {r.finishedAt ? formatDateTime(r.finishedAt) : r.scrapped > 0 ? 'Scrapped' : 'In progress'}
                    {r.minutes !== null ? <span className="block text-xs text-slate-700">{r.minutes} min</span> : null}
                  </td>
                  <td className="p-2">
                    {r.started} · {r.good} · {r.scrapped} · {r.reworked}
                  </td>
                  <td className="p-2">{r.reasons.length ? r.reasons.map(reasonLabel).join(', ') : '—'}</td>
                  <td className="p-2">{formatCents(r.costCents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </ScrollRegion>
      </section>
    </div>
  );
}
