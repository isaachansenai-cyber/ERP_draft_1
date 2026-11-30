import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { SupplierRequestsList, useSupplierRequests } from '../components/SupplierRequests';
import { Badge, Empty, Loading, Notice, QueryError, ScrollRegion } from '../components/ui';
import { formatCents, formatDateTime } from '../lib/format';
import { cell, type SalesSummary, type SummaryRow } from '../lib/salesSummary';
import { callRpc } from '../lib/rpc';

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

interface Tile {
  label: string;
  value: string;
  note?: string;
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
function todayTiles(rows: SummaryRow[]): Tile[] {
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
    { label: 'Net sales', value: money(net) },
    { label: 'Orders completed', value: String(orders) },
    { label: 'Average order', value: net !== null && orders > 0 ? formatCents(Math.round(net / orders)) : '—' },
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

function TodayTiles({ rows }: { rows: SummaryRow[] }) {
  return (
    <dl className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4" data-testid="today-tiles">
      {todayTiles(rows).map((t) => (
        <div key={t.label} className="rounded-md bg-paper p-3">
          <dt className="text-xs text-slate-700">{t.label}</dt>
          <dd className="text-xl font-bold text-charcoal">{t.value}</dd>
          {t.note ? <dd className="text-xs text-slate-700">{t.note}</dd> : null}
        </div>
      ))}
    </dl>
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
}: {
  businessDate: string;
  locationId: string;
  isOwner: boolean;
}) {
  const ids = isOwner ? undefined : [locationId];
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
            <TodayTiles rows={summary.data.locations} />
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
        />
      ) : null}

      {context.is_owner ? <SupplierRequestsCard /> : null}

      {selectedLocation?.role === 'manager' ? <ReorderAlertsCard locationId={selectedLocation.location_id} /> : null}

      {context.roles.length === 0 ? (
        <Notice tone="warning" title="No location access">
          Your account is signed in but has no active role. Ask the owner to grant a location membership.
        </Notice>
      ) : null}
    </section>
  );
}
