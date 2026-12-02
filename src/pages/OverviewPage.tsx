import { useQueries, useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { SupplierRequestsList, useSupplierRequests } from '../components/SupplierRequests';
import { Badge, Empty, Loading, Notice, QueryError, ScrollRegion } from '../components/ui';
import { formatCents, formatDateTime } from '../lib/format';
import { cell, type SalesSummary, type SummaryRow } from '../lib/salesSummary';
import { callRpc } from '../lib/rpc';
import { supabase } from '../lib/supabase';

interface ReorderAlerts {
  refreshed_at: string;
  locations: Array<{
    location_id: string;
    location_name: string;
    items: Array<{
      item_id: string;
      name: string;
      base_unit: string;
      available: string;
      reorder_point: string;
      on_order: string;
      next_expected_date: string | null;
    }>;
  }>;
}

function trim(value: string): string {
  return value.includes('.') ? value.replace(/0+$/, '').replace(/\.$/, '') : value;
}

/**
 * Low-stock card for the location's manager (not the owner, ADR 0034). Live:
 * re-checked on open and every minute; an item drops off once stock is back at
 * or above its reorder point. Nothing is stored.
 */
function ReorderAlertsCard({ locationId }: { locationId: string }) {
  const alerts = useQuery({
    queryKey: ['reorder-alerts'],
    queryFn: () => callRpc<ReorderAlerts>('get_reorder_alerts', {}),
    refetchInterval: 60_000,
  });
  if (alerts.isPending) return <Loading label="Checking reorder points…" />;
  if (alerts.error) return <QueryError error={alerts.error} onRetry={() => void alerts.refetch()} />;
  const here = alerts.data.locations.find((l) => l.location_id === locationId);
  const items = here?.items ?? [];
  return (
    <section
      aria-labelledby="reorder-heading"
      className={`rounded-lg border-2 bg-white p-4 ${items.length ? 'border-amber-600' : 'border-slate-300'}`}
      data-testid="reorder-alerts"
    >
      <h2 id="reorder-heading" className="flex flex-wrap items-center gap-2 text-lg font-semibold">
        Needs reordering{here ? ` — ${here.location_name}` : ''}
        {items.length ? (
          <Badge tone="warn">{items.length} below reorder point</Badge>
        ) : (
          <Badge tone="good">All above</Badge>
        )}
      </h2>
      <p className="text-xs text-slate-600">
        Checked {formatDateTime(alerts.data.refreshed_at)} · refreshes every minute
      </p>
      {items.length === 0 ? (
        <div className="mt-2">
          <Empty>No item is below its reorder point.</Empty>
        </div>
      ) : (
        <ul className="mt-2 flex flex-col gap-2">
          {items.map((i) => (
            <li
              key={i.item_id}
              className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-slate-200 pb-2 text-sm"
              data-testid={`reorder-${i.item_id}`}
            >
              <span className="mr-auto">
                <span className="font-mono">{i.item_id}</span> <span className="font-semibold">{i.name}</span> ·
                available {trim(i.available)} {i.base_unit} · reorder point {trim(i.reorder_point)} {i.base_unit}
                {Number(i.on_order) > 0
                  ? ` · on order ${trim(i.on_order)}${i.next_expected_date ? ` (next ${i.next_expected_date})` : ''}`
                  : ' · nothing on order'}
              </span>
              <Link
                to={`/inventory?chart=${encodeURIComponent(i.item_id)}`}
                className="inline-flex min-h-11 items-center underline"
              >
                View chart
              </Link>
              <Link to="/purchasing/orders" className="inline-flex min-h-11 items-center underline">
                Purchasing
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

interface CountVarianceAlerts {
  threshold_pct: number;
  days: number;
  alerts: Array<{
    count_id: string;
    location_id: string;
    item_id: string;
    name: string;
    base_unit: string;
    counted_on: string;
    counted_by: string | null;
    expected_qty: string;
    counted_qty: string;
    variance: string;
    variance_pct: number | null;
    variance_value_cents: number;
  }>;
}

/**
 * Stock that went missing (or appeared) without a record shows up as a count
 * difference. Recent counts that missed by more than 10% are listed here so the
 * manager looks into them (ADR 0055).
 */
function CountVarianceCard({ locationId }: { locationId: string }) {
  const alerts = useQuery({
    queryKey: ['count-variance-alerts', locationId],
    queryFn: () => callRpc<CountVarianceAlerts>('get_count_variance_alerts', { p_location_id: locationId }),
  });
  if (alerts.isPending) return <Loading label="Checking recent counts…" />;
  if (alerts.error) return <QueryError error={alerts.error} onRetry={() => void alerts.refetch()} />;
  const items = alerts.data.alerts;
  return (
    <section
      aria-labelledby="count-variance-heading"
      className={`rounded-lg border-2 bg-white p-4 ${items.length ? 'border-amber-600' : 'border-slate-300'}`}
      data-testid="count-variance-alerts"
    >
      <h2 id="count-variance-heading" className="flex flex-wrap items-center gap-2 text-lg font-semibold">
        Count differences to look into
        {items.length ? (
          <Badge tone="warn">
            {items.length} off by more than {alerts.data.threshold_pct}%
          </Badge>
        ) : (
          <Badge tone="good">None</Badge>
        )}
      </h2>
      <p className="text-xs text-slate-600">
        Stock counts posted in the last {alerts.data.days} days where the shelf differed from the system by more than{' '}
        {alerts.data.threshold_pct}%. Usually unrecorded waste, portioning or a receiving mistake.
      </p>
      {items.length === 0 ? (
        <div className="mt-2">
          <Empty>No recent count was off by more than {alerts.data.threshold_pct}%.</Empty>
        </div>
      ) : (
        <ul className="mt-2 flex flex-col gap-2">
          {items.map((a) => (
            <li
              key={`${a.count_id}-${a.item_id}`}
              className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-slate-200 pb-2 text-sm"
              data-testid={`count-variance-${a.item_id}`}
            >
              <span className="mr-auto">
                <span className="font-mono">{a.item_id}</span> <span className="font-semibold">{a.name}</span> ·
                expected {trim(a.expected_qty)} {a.base_unit}, counted {trim(a.counted_qty)} {a.base_unit} (
                {Number(a.variance) > 0 ? '+' : ''}
                {trim(a.variance)} {a.base_unit}
                {a.variance_pct === null ? '' : `, ${a.variance_pct > 0 ? '+' : ''}${a.variance_pct}%`},{' '}
                {money(a.variance_value_cents)}) · counted {a.counted_on}
                {a.counted_by ? ` by ${a.counted_by}` : ''}
              </span>
              <Link
                to={`/inventory?chart=${encodeURIComponent(a.item_id)}`}
                className="inline-flex min-h-11 items-center underline"
              >
                View chart
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

interface Tile {
  label: string;
  value: string;
  note?: string;
  /** Whole-percent change vs yesterday; null/undefined hides the arrow. */
  change?: number | null;
}

/** Today vs yesterday from the 7-day chart's last two days (same source for both). */
interface DayChanges {
  net: number | null;
  orders: number | null;
  average: number | null;
}

function pctChange(today: number, yesterday: number): number | null {
  return yesterday > 0 ? Math.round(((today - yesterday) / yesterday) * 100) : null;
}

function money(cents: number | null): string {
  return cents === null ? '—' : formatCents(cents);
}

type NumKey = {
  [K in keyof SummaryRow]-?: NonNullable<SummaryRow[K]> extends number ? K : never;
}[keyof SummaryRow];

/** Add up one numeric field across the locations; null when no location reports it. */
function total(rows: SummaryRow[], key: NumKey): number | null {
  let sum: number | null = null;
  for (const r of rows) {
    const v = r[key];
    if (v !== null && v !== undefined) sum = (sum ?? 0) + Number(v);
  }
  return sum;
}

/** Today's headline numbers for the locations in scope (display-only sums of what the server returned). */
function todayTiles(rows: SummaryRow[], changes?: DayChanges): Tile[] {
  const orders = total(rows, 'completed_orders') ?? 0;
  const net = total(rows, 'net_sales_cents');
  const samples = total(rows, 'fulfillment_samples') ?? 0;
  const minutes = rows.reduce(
    (a, r) => a + Number(r.average_fulfillment_minutes ?? 0) * Number(r.fulfillment_samples ?? 0),
    0,
  );
  const refunded = total(rows, 'recorded_refunds_cents');
  const refundedOrders = total(rows, 'refunded_orders') ?? 0;
  const lowStock = total(rows, 'low_stock_items');
  return [
    { label: 'Net sales', value: money(net), change: changes?.net },
    { label: 'Orders completed', value: String(orders), change: changes?.orders },
    {
      label: 'Average order',
      value: net !== null && orders > 0 ? formatCents(Math.round(net / orders)) : '—',
      change: changes?.average,
    },
    { label: 'Average prep time', value: samples > 0 ? `${Math.round(minutes / samples)} min` : '—' },
    { label: 'Gross margin', value: money(total(rows, 'gross_margin_cents')) },
    {
      label: 'Refunds',
      value: money(refunded),
      note: refundedOrders ? `${refundedOrders} order${refundedOrders === 1 ? '' : 's'}` : undefined,
    },
    { label: 'Waste cost', value: money(total(rows, 'waste_cost_cents')) },
    { label: 'Low-stock items', value: lowStock === null ? '—' : String(lowStock) },
  ];
}

function ChangeNote({ change }: { change: number }) {
  if (change === 0) return <dd className="text-xs text-slate-700">Same as yesterday</dd>;
  const up = change > 0;
  return (
    <dd className={`text-xs font-semibold ${up ? 'text-green-800' : 'text-emerald-800'}`}>
      <span aria-hidden="true">{up ? '▲' : '▼'} </span>
      <span className="sr-only">{up ? 'Up ' : 'Down '}</span>
      {Math.abs(change)}% vs yesterday
    </dd>
  );
}

function TodayTiles({ rows, changes }: { rows: SummaryRow[]; changes?: DayChanges }) {
  return (
    <dl className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4" data-testid="today-tiles">
      {todayTiles(rows, changes).map((t) => (
        <div key={t.label} className="rounded-md bg-paper p-3">
          <dt className="text-xs text-slate-700">{t.label}</dt>
          <dd className="text-xl font-bold text-charcoal">{t.value}</dd>
          {t.note ? <dd className="text-xs text-slate-700">{t.note}</dd> : null}
          {t.change !== null && t.change !== undefined ? <ChangeNote change={t.change} /> : null}
        </div>
      ))}
    </dl>
  );
}

// ---------- Charts (drawn with plain HTML bars; every value comes from get_sales_summary or orders) ----------

const DAY_MS = 86_400_000;
const daysBefore = (isoDate: string, days: number) =>
  new Date(Date.parse(`${isoDate}T00:00:00Z`) - days * DAY_MS).toISOString().slice(0, 10);
const weekday = (isoDate: string) =>
  new Date(`${isoDate}T00:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
const monthName = (isoDate: string) =>
  new Date(`${isoDate}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' });

/** $2.4k style label for chart bars (the tiles and table keep exact cents). */
function compactMoney(cents: number): string {
  const dollars = cents / 100;
  if (dollars >= 1000) return `$${(dollars / 1000).toFixed(1)}k`;
  return `$${Math.round(dollars)}`;
}

/** First day of every month from fromIso's month to toIso's month (at most the last 12). */
function monthStarts(fromIso: string, toIso: string): string[] {
  let y = Number(fromIso.slice(0, 4));
  let m = Number(fromIso.slice(5, 7));
  const ty = Number(toIso.slice(0, 4));
  const tm = Number(toIso.slice(5, 7));
  const out: string[] = [];
  while (y < ty || (y === ty && m <= tm)) {
    out.push(`${y}-${String(m).padStart(2, '0')}-01`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return out.slice(-12);
}

function monthEnd(monthStart: string): string {
  const y = Number(monthStart.slice(0, 4));
  const m = Number(monthStart.slice(5, 7));
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

interface Totals {
  net: number;
  orders: number;
}

function sumRows(rows: SummaryRow[]): Totals {
  return rows.reduce(
    (a, r) => ({ net: a.net + Number(r.net_sales_cents ?? 0), orders: a.orders + Number(r.completed_orders ?? 0) }),
    { net: 0, orders: 0 },
  );
}

interface ColumnBar {
  key: string;
  label: string;
  value: number;
  note?: string;
  highlight?: boolean;
}

/** Vertical bar chart. Values are shown as text above each bar, so the bars themselves are decorative. */
function ColumnChart({
  title,
  bars,
  testId,
  footnote,
}: {
  title: string;
  bars: ColumnBar[];
  testId: string;
  footnote?: string;
}) {
  const max = Math.max(0, ...bars.map((b) => b.value));
  return (
    <figure className="rounded-lg border border-slate-300 bg-white p-4" data-testid={testId}>
      <figcaption className="text-base font-semibold text-charcoal">{title}</figcaption>
      <ol className="mt-3 flex h-44 items-end gap-2 border-b border-slate-300">
        {bars.map((b) => {
          const pct = max > 0 ? (b.value / max) * 100 : 0;
          return (
            <li key={b.key} className="flex h-full min-w-0 flex-1 flex-col items-center justify-end">
              <span className={`text-xs ${b.highlight ? 'font-bold text-charcoal' : 'text-slate-700'}`}>
                <span className="sr-only">{b.label}: </span>
                {compactMoney(b.value)}
              </span>
              <div
                aria-hidden="true"
                className={`w-full max-w-12 rounded-t ${b.highlight ? 'bg-emerald-800' : 'bg-emerald-300'}`}
                style={{ height: `${b.value > 0 ? Math.max(pct, 2) : 0}%` }}
              />
            </li>
          );
        })}
      </ol>
      <div aria-hidden="true" className="mt-1 flex gap-2">
        {bars.map((b) => (
          <div key={b.key} className="min-w-0 flex-1 text-center text-xs leading-tight text-slate-700">
            <span className={b.highlight ? 'font-bold text-charcoal' : ''}>{b.label}</span>
            {b.note ? <span className="block">{b.note}</span> : null}
          </div>
        ))}
      </div>
      {footnote ? <p className="mt-2 text-xs text-slate-700">{footnote}</p> : null}
    </figure>
  );
}

type ReportDateRange = {
  first_date: string | null;
  history_first_date: string | null;
  history_last_date: string | null;
  today: string;
};

/** Net sales per month: the demo's stored history (May–Oct) plus live app sales, same source as the Dashboard's "All data". */
function MonthlySalesChart({ businessDate, ids, demo }: { businessDate: string; ids?: string[]; demo: boolean }) {
  const range = useQuery({
    queryKey: ['report-date-range'],
    enabled: demo,
    queryFn: () => callRpc<ReportDateRange>('get_report_date_range', {}),
  });
  const source = demo ? 'combined' : 'operational';
  const first = demo ? (range.data?.first_date ?? null) : daysBefore(businessDate, 180);
  const months = first ? monthStarts(first, businessDate) : [];
  const results = useQueries({
    queries: months.map((start) => {
      const end = monthEnd(start) < businessDate ? monthEnd(start) : businessDate;
      return {
        queryKey: ['sales-summary', start, end, ids?.join(','), source],
        queryFn: () =>
          callRpc<SalesSummary>('get_sales_summary', {
            p_from: start,
            p_to: end,
            p_location_ids: ids,
            p_source: source,
          }),
        refetchInterval: 60_000,
      };
    }),
  });
  if (demo && range.isPending) return <Loading label="Loading monthly sales…" />;
  if (range.error) return <QueryError error={range.error} onRetry={() => void range.refetch()} />;
  const failed = results.find((r) => r.error);
  if (failed?.error) return <QueryError error={failed.error} onRetry={() => void failed.refetch()} />;
  if (months.length === 0) return null;
  if (results.some((r) => r.isPending)) return <Loading label="Loading monthly sales…" />;
  const historyLast = range.data?.history_last_date ?? null;
  const bars: ColumnBar[] = months.map((start, i) => ({
    key: start,
    label: monthName(start),
    value: sumRows(results[i]?.data?.locations ?? []).net,
    note: historyLast && start > historyLast ? '(live sales)' : undefined,
    highlight: i === months.length - 1,
  }));
  return (
    <ColumnChart
      title="Net sales by month"
      bars={bars}
      testId="chart-monthly"
      footnote={
        historyLast
          ? `Through ${historyLast}: stored demo sales history. After that: sales rung up in the app.`
          : undefined
      }
    />
  );
}

/** Live net sales for the last 7 business days (today highlighted). Also feeds the tiles' "vs yesterday". */
function useLastSevenDays(businessDate: string, ids?: string[]) {
  const dates = Array.from({ length: 7 }, (_, i) => daysBefore(businessDate, 6 - i));
  const results = useQueries({
    queries: dates.map((d) => ({
      queryKey: ['sales-summary', d, d, ids?.join(','), 'operational'],
      queryFn: () =>
        callRpc<SalesSummary>('get_sales_summary', {
          p_from: d,
          p_to: d,
          p_location_ids: ids,
          p_source: 'operational',
        }),
      refetchInterval: 60_000,
    })),
  });
  const ready = results.every((r) => r.data);
  const days = ready ? dates.map((d, i) => ({ date: d, ...sumRows(results[i]!.data!.locations) })) : null;
  return { dates, days, results };
}

function changesFrom(days: Array<{ net: number; orders: number }> | null): DayChanges | undefined {
  if (!days) return undefined;
  const t = days[6]!;
  const y = days[5]!;
  return {
    net: pctChange(t.net, y.net),
    orders: pctChange(t.orders, y.orders),
    average: t.orders > 0 && y.orders > 0 ? pctChange(t.net / t.orders, y.net / y.orders) : null,
  };
}

function WeekSalesChart({ week }: { week: ReturnType<typeof useLastSevenDays> }) {
  const failed = week.results.find((r) => r.error);
  if (failed?.error) return <QueryError error={failed.error} onRetry={() => void failed.refetch()} />;
  if (!week.days) return <Loading label="Loading the last 7 days…" />;
  const bars: ColumnBar[] = week.days.map((d, i) => ({
    key: d.date,
    label: i === 6 ? 'Today' : weekday(d.date),
    value: d.net,
    highlight: i === 6,
  }));
  return (
    <ColumnChart
      title="Net sales, last 7 days"
      bars={bars}
      testId="chart-week"
      footnote="Sales rung up in the app (live)."
    />
  );
}

/** Today's net sales at every location, biggest first. Managers see other locations' sales totals only. */
function LocationSalesChart({ businessDate }: { businessDate: string }) {
  const summary = useQuery({
    queryKey: ['sales-summary', businessDate, businessDate, undefined, 'operational'],
    queryFn: () =>
      callRpc<SalesSummary>('get_sales_summary', {
        p_from: businessDate,
        p_to: businessDate,
        p_location_ids: undefined,
        p_source: 'operational',
      }),
    refetchInterval: 60_000,
  });
  return (
    <figure className="rounded-lg border border-slate-300 bg-white p-4" data-testid="chart-locations">
      <figcaption className="text-base font-semibold text-charcoal">Sales by location, today</figcaption>
      {summary.isPending ? (
        <Loading />
      ) : summary.error ? (
        <QueryError error={summary.error} onRetry={() => void summary.refetch()} />
      ) : (
        (() => {
          const rows = [...summary.data.locations].sort(
            (a, b) => Number(b.net_sales_cents) - Number(a.net_sales_cents),
          );
          const max = Math.max(0, ...rows.map((r) => Number(r.net_sales_cents ?? 0)));
          return (
            <ul className="mt-3 flex flex-col gap-3">
              {rows.map((r) => {
                const v = Number(r.net_sales_cents ?? 0);
                return (
                  <li key={r.location_id} className="text-sm">
                    <div className="flex justify-between gap-2">
                      <span>{r.location_name}</span>
                      <span className="font-semibold">{formatCents(v)}</span>
                    </div>
                    <div aria-hidden="true" className="mt-1 h-3 rounded-full bg-emerald-100">
                      <div
                        className="h-3 rounded-full bg-emerald-800"
                        style={{ width: `${max > 0 ? Math.max((v / max) * 100, v > 0 ? 2 : 0) : 0}%` }}
                      />
                    </div>
                  </li>
                );
              })}
            </ul>
          );
        })()
      )}
    </figure>
  );
}

interface MealOrder {
  revision: number;
  order_lines: Array<{ revision: number; quantity: number | string; items: { name: string } | null }>;
}

/** The 5 meals sold most today (completed orders, by quantity), from the live orders table. */
function TopMealsChart({
  businessDate,
  locationId,
  isOwner,
}: {
  businessDate: string;
  locationId: string;
  isOwner: boolean;
}) {
  const meals = useQuery({
    queryKey: ['top-meals', businessDate, isOwner ? 'all' : locationId],
    queryFn: async () => {
      let q = supabase
        .from('orders')
        .select('revision, order_lines(revision, quantity, items!order_lines_item_id_is_sellable_fkey(name))')
        .eq('status', 'completed')
        .eq('completed_business_date', businessDate);
      if (!isOwner) q = q.eq('location_id', locationId);
      const { data, error } = await q.limit(1000);
      if (error) throw error;
      const counts = new Map<string, number>();
      for (const o of data as unknown as MealOrder[]) {
        for (const l of o.order_lines) {
          if (l.revision !== o.revision || !l.items) continue;
          counts.set(l.items.name, (counts.get(l.items.name) ?? 0) + Number(l.quantity));
        }
      }
      return [...counts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 5)
        .map(([name, qty]) => ({ name, qty }));
    },
    refetchInterval: 60_000,
  });
  return (
    <figure className="rounded-lg border border-slate-300 bg-white p-4" data-testid="chart-top-meals">
      <figcaption className="text-base font-semibold text-charcoal">Top meals today</figcaption>
      {meals.isPending ? (
        <Loading />
      ) : meals.error ? (
        <QueryError error={meals.error} onRetry={() => void meals.refetch()} />
      ) : meals.data.length === 0 ? (
        <p className="mt-3 text-sm text-slate-700">No completed orders yet today. Ring up a sale and it shows here.</p>
      ) : (
        <ol className="mt-3 flex flex-col gap-3">
          {meals.data.map((m, i) => (
            <li key={m.name} className="text-sm">
              <div className="flex justify-between gap-2">
                <span>
                  {i + 1}. {m.name}
                </span>
                <span className="font-semibold">{m.qty} sold</span>
              </div>
              <div aria-hidden="true" className="mt-1 h-2 rounded-full bg-emerald-100">
                <div
                  className="h-2 rounded-full bg-emerald-600"
                  style={{ width: `${(m.qty / meals.data[0]!.qty) * 100}%` }}
                />
              </div>
            </li>
          ))}
        </ol>
      )}
    </figure>
  );
}

const TODAY_COLUMNS: Array<{ key: keyof SummaryRow; label: string; money?: boolean; sum?: boolean }> = [
  { key: 'completed_orders', label: 'Completed orders', sum: true },
  { key: 'net_sales_cents', label: 'Net sales', money: true, sum: true },
  { key: 'recorded_tenders_cents', label: 'Recorded payments', money: true, sum: true },
  { key: 'average_order_value_cents', label: 'Avg order value', money: true },
  { key: 'cancelled_orders', label: 'Cancelled orders', sum: true },
  { key: 'average_fulfillment_minutes', label: 'Avg fulfillment (min)' },
];

/**
 * Today's sales at a glance (ADR 0039): the manager's own location, or every
 * location plus a total for the owner. Same server function as the Dashboard.
 */
function TodaySummaryCard({
  businessDate,
  locationId,
  isOwner,
  demo,
}: {
  businessDate: string;
  locationId: string;
  isOwner: boolean;
  demo: boolean;
}) {
  const ids = isOwner ? undefined : [locationId];
  const week = useLastSevenDays(businessDate, ids);
  const summary = useQuery({
    queryKey: ['sales-summary', businessDate, businessDate, ids?.join(','), 'operational'],
    queryFn: () =>
      callRpc<SalesSummary>('get_sales_summary', {
        p_from: businessDate,
        p_to: businessDate,
        p_location_ids: ids,
        p_source: 'operational',
      }),
    refetchInterval: 60_000,
  });
  return (
    <section
      aria-labelledby="today-heading"
      className="rounded-lg border border-slate-300 bg-white p-4"
      data-testid="today-summary"
    >
      <h2 id="today-heading" className="flex flex-wrap items-center gap-2 text-lg font-semibold">
        Today’s sales
        <Link to="/dashboard/sales" className="ml-auto inline-flex min-h-11 items-center text-sm font-normal underline">
          Open full dashboard
        </Link>
      </h2>
      {summary.isPending ? (
        <Loading />
      ) : summary.error ? (
        <QueryError error={summary.error} onRetry={() => void summary.refetch()} />
      ) : (
        <>
          <p className="text-xs text-slate-600" data-testid="today-scope">
            {summary.data.data_label} · {summary.data.date_from} ({summary.data.timezone}) · {summary.data.currency} ·
            refreshed {formatDateTime(summary.data.refreshed_at)}
          </p>
          {summary.data.locations.length === 0 ? (
            <Empty>No locations in scope.</Empty>
          ) : (
            <TodayTiles rows={summary.data.locations} changes={changesFrom(week.days)} />
          )}
          <div className="mt-4 flex flex-col gap-4" data-testid="overview-charts">
            <MonthlySalesChart businessDate={businessDate} ids={ids} demo={demo} />
            <WeekSalesChart week={week} />
            <div className="grid gap-4 md:grid-cols-2">
              <LocationSalesChart businessDate={businessDate} />
              <TopMealsChart businessDate={businessDate} locationId={locationId} isOwner={isOwner} />
            </div>
          </div>
          {summary.data.locations.length === 0 ? null : (
            <h3 className="mt-4 text-base font-semibold text-charcoal">Today’s sales by location</h3>
          )}
          {summary.data.locations.length === 0 ? null : (
            <ScrollRegion label="Today’s sales by location">
              <table className="mt-2 w-full border-collapse text-sm">
                <thead>
                  <tr className="border-b border-slate-400 text-left">
                    <th scope="col" className="p-2">
                      Location
                    </th>
                    {TODAY_COLUMNS.map((c) => (
                      <th key={c.key} scope="col" className="p-2">
                        {c.label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {summary.data.locations.map((r) => (
                    <tr
                      key={r.location_id}
                      className="border-b border-slate-200"
                      data-testid={`today-${r.location_id}`}
                    >
                      <th scope="row" className="p-2 text-left font-semibold">
                        {r.location_name}
                      </th>
                      {TODAY_COLUMNS.map((c) => (
                        <td key={c.key} className="p-2">
                          {cell(r, c.key, c.money)}
                        </td>
                      ))}
                    </tr>
                  ))}
                  {isOwner && summary.data.locations.length > 1 ? (
                    <tr className="font-semibold" data-testid="today-total">
                      <th scope="row" className="p-2 text-left">
                        All locations
                      </th>
                      {TODAY_COLUMNS.map((c) => {
                        if (!c.sum)
                          return (
                            <td key={c.key} className="p-2">
                              —
                            </td>
                          );
                        // Display-only sum of whole cents / counts the server returned.
                        const total = summary.data.locations.reduce((acc, r) => acc + Number(r[c.key] ?? 0), 0);
                        return (
                          <td key={c.key} className="p-2">
                            {c.money ? formatCents(total) : total}
                          </td>
                        );
                      })}
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </ScrollRegion>
          )}
        </>
      )}
    </section>
  );
}

/** Owner: supplier change requests from managers, reviewed at login (ADR 0038). */
function SupplierRequestsCard() {
  const pending = useSupplierRequests('pending');
  const count = pending.data?.requests.length ?? 0;
  return (
    <section
      aria-labelledby="supplier-requests-overview-heading"
      className={`rounded-lg border-2 bg-white p-4 ${count ? 'border-amber-600' : 'border-slate-300'}`}
      data-testid="supplier-requests-card"
    >
      <h2 id="supplier-requests-overview-heading" className="flex flex-wrap items-center gap-2 text-lg font-semibold">
        Supplier change requests
        {pending.data ? (
          count ? (
            <Badge tone="warn">{count} waiting for review</Badge>
          ) : (
            <Badge tone="good">None waiting</Badge>
          )
        ) : null}
      </h2>
      <div className="mt-2">
        <SupplierRequestsList status="pending" />
      </div>
    </section>
  );
}

/** Shortcuts to the most-used screens. Buttons (not links) so they never duplicate the nav links. */
function QuickActions({ isManager }: { isManager: boolean }) {
  const navigate = useNavigate();
  const actions = [
    { to: '/pos', label: 'New sale', primary: true },
    { to: '/kitchen', label: 'Kitchen' },
    { to: '/returns', label: 'Refunds & returns' },
    ...(isManager ? [{ to: '/customer-invoices', label: 'Customer invoices' }] : []),
  ];
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-4" data-testid="quick-actions">
      {actions.map((a) => (
        <button
          key={a.to}
          type="button"
          onClick={() => navigate(a.to)}
          className={`min-h-11 rounded-md border-2 border-emerald-800 px-3 py-2 text-sm font-semibold focus-visible:outline focus-visible:outline-4 focus-visible:outline-offset-2 focus-visible:outline-amber-500 ${
            a.primary
              ? 'bg-emerald-800 text-white hover:bg-emerald-900'
              : 'bg-white text-emerald-800 hover:bg-emerald-50'
          }`}
        >
          {a.label}
        </button>
      ))}
    </div>
  );
}

export function OverviewPage() {
  const { context, selectedLocation } = useAuth();

  if (!context) return <Loading />;
  return (
    <section aria-labelledby="overview-heading" className="flex flex-col gap-6">
      <h1 id="overview-heading" className="text-2xl font-bold">
        Overview
      </h1>

      <div className="flex flex-wrap items-center gap-4 rounded-lg bg-charcoal p-4" data-testid="overview-banner">
        <img src={`${import.meta.env.BASE_URL}brand/logo.webp`} alt="" className="h-16 w-16 rounded-full" />
        <div className="min-w-0">
          <p className="text-xl font-bold text-cream">{context.company_name}</p>
          <p className="text-sm text-cream">
            {selectedLocation?.location_name ?? 'No location'} · {selectedLocation?.role ?? 'no location access'} ·{' '}
            {context.employee?.display_name} · business date {context.business_date}
          </p>
        </div>
        <span className="ml-auto rounded bg-cream px-2 py-1 text-xs font-semibold text-charcoal">
          {context.posting_enabled ? 'Posting on' : 'Posting off'}
        </span>
      </div>

      {selectedLocation ? <QuickActions isManager={selectedLocation.role !== 'employee'} /> : null}

      {selectedLocation && selectedLocation.role !== 'employee' ? (
        <TodaySummaryCard
          businessDate={context.business_date}
          locationId={selectedLocation.location_id}
          isOwner={Boolean(context.is_owner)}
          demo={context.data_mode === 'demo'}
        />
      ) : null}

      {context.is_owner ? <SupplierRequestsCard /> : null}

      {selectedLocation?.role === 'manager' ? <ReorderAlertsCard locationId={selectedLocation.location_id} /> : null}
      {selectedLocation && selectedLocation.role !== 'employee' ? (
        <CountVarianceCard locationId={selectedLocation.location_id} />
      ) : null}

      {context.roles.length === 0 ? (
        <Notice tone="warning" title="No location access">
          Your account is signed in but has no active role. Ask the owner to grant a location membership.
        </Notice>
      ) : null}
    </section>
  );
}
