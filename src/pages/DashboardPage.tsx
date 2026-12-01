import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Navigate, NavLink, useParams } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { Button, Empty, Field, inputClass, Loading, QueryError, ScrollRegion } from '../components/ui';
import { formatDateTime } from '../lib/format';
import { callRpc } from '../lib/rpc';
import { cell, rowsForTab, TABS, toCsv, type SalesSummary } from '../lib/salesSummary';
import { InventoryTurnoverPanel } from './dashboard/InventoryTurnoverPanel';

export { cell, ACCOUNTING_COLUMNS, rowsForTab, SALES_COLUMNS, TABS, toCsv } from '../lib/salesSummary';
export type { DashboardTab, SalesSummary, SummaryRow } from '../lib/salesSummary';

// The server accepts at most 366 days per report.
const MAX_RANGE_DAYS = 366;
const daysBefore = (isoDate: string, days: number) =>
  new Date(Date.parse(`${isoDate}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
const latest = (a: string, b: string) => (a > b ? a : b);

type Source = 'combined' | 'operational' | 'historical';
type ReportDateRange = {
  first_date: string | null;
  history_first_date: string | null;
  history_last_date: string | null;
  today: string;
};

export function DashboardPage() {
  const { context, selectedLocation } = useAuth();
  const { tab } = useParams();
  const queryClient = useQueryClient();
  const today = context?.business_date ?? '';
  const isEmployee = !context?.is_owner && !context?.roles.some((r) => r.role === 'manager');
  const demo = context?.data_mode === 'demo';
  // In the demo, managers and the owner start on "all data": operational orders plus the synthetic
  // history, from the first recorded sale to today (ADR 0049). Employees keep a single business date.
  const allData = demo && !isEmployee;
  const range = useQuery({
    queryKey: ['report-date-range'],
    enabled: allData,
    queryFn: () => callRpc<ReportDateRange>('get_report_date_range', {}),
  });
  const [fromInput, setFrom] = useState<string | null>(null);
  const [toInput, setTo] = useState<string | null>(null);
  const to = toInput ?? today;
  const [scope, setScope] = useState<'all' | 'selected'>(isEmployee ? 'selected' : 'all');
  // Defaults follow the signed-in context (it can arrive after the first render) until the user picks.
  const [sourceInput, setSource] = useState<Source | null>(null);
  const source: Source = sourceInput ?? (allData ? 'combined' : 'operational');
  const firstDate = range.data?.first_date ? latest(range.data.first_date, daysBefore(today, MAX_RANGE_DAYS)) : null;
  const defaultFrom = allData ? (firstDate ?? (range.isPending ? '' : today)) : today;
  const from = fromInput ?? defaultFrom;
  const effectiveTo = isEmployee ? from : to;
  const locationIds = scope === 'selected' && selectedLocation ? [selectedLocation.location_id] : undefined;
  // Inventory turnover (ADR 0054) is cost data: managers and the owner only.
  const tabs: ReadonlyArray<{ id: string; label: string }> = isEmployee
    ? TABS
    : [...TABS, { id: 'inventory', label: 'Inventory turnover' }];
  const inventoryTab = tab === 'inventory' && !isEmployee;

  const summary = useQuery({
    queryKey: ['sales-summary', from, effectiveTo, locationIds?.join(','), source],
    enabled: Boolean(from && effectiveTo) && !inventoryTab,
    queryFn: () =>
      callRpc<SalesSummary>('get_sales_summary', {
        p_from: from,
        p_to: effectiveTo,
        p_location_ids: locationIds,
        p_source: source,
      }),
    // Flatten the waste breakdown into columns (display and CSV only; values come from the server).
    select: (data) => ({
      ...data,
      locations: data.locations.map((r) => ({
        ...r,
        cancellation_waste_cents: r.waste_breakdown?.post_start_cancellations_cents,
        waste_reports_cents: r.waste_breakdown?.waste_reports_cents,
        transit_loss_cents: r.waste_breakdown?.transit_loss_cents,
      })),
    }),
  });

  if (tab !== 'sales' && tab !== 'accounting' && !inventoryTab) return <Navigate to="/dashboard/sales" replace />;
  const current = TABS.find((t) => t.id === tab) ?? TABS[0];
  const rows = summary.data ? rowsForTab(summary.data.locations, current.id) : [];

  function exportCsv() {
    if (!summary.data) return;
    const blob = new Blob([toCsv(summary.data, current.id)], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${current.id}-${summary.data.source}-${summary.data.date_from}-${summary.data.date_to}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  return (
    <section aria-labelledby="dashboard-heading" className="flex flex-col gap-4">
      <h1 id="dashboard-heading" className="text-2xl font-bold">
        Financial Dashboard
      </h1>
      <nav aria-label="Dashboard sections" className="flex flex-wrap gap-2">
        {tabs.map((t) => (
          <NavLink
            key={t.id}
            to={`/dashboard/${t.id}`}
            className={({ isActive }) =>
              `inline-flex min-h-11 items-center rounded-md border px-3 text-sm font-semibold ${isActive ? 'border-emerald-800 bg-emerald-800 text-white' : 'border-slate-400 bg-white'}`
            }
          >
            {t.label}
          </NavLink>
        ))}
      </nav>
      <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => e.preventDefault()}>
        <Field label={isEmployee ? 'Business date' : 'From'} htmlFor="dash-from">
          <input
            id="dash-from"
            type="date"
            className={inputClass}
            value={from}
            onChange={(e) => setFrom(e.target.value)}
          />
        </Field>
        {isEmployee ? null : (
          <Field label="To" htmlFor="dash-to">
            <input id="dash-to" type="date" className={inputClass} value={to} onChange={(e) => setTo(e.target.value)} />
          </Field>
        )}
        {isEmployee ? null : (
          <Field label="Locations" htmlFor="dash-scope">
            <select
              id="dash-scope"
              className={inputClass}
              value={scope}
              onChange={(e) => setScope(e.target.value as 'all' | 'selected')}
            >
              <option value="all">All locations</option>
              <option value="selected">{selectedLocation?.location_name ?? 'Selected location'}</option>
            </select>
          </Field>
        )}
        {allData ? (
          <Field label="Data source" htmlFor="dash-source">
            <select
              id="dash-source"
              className={inputClass}
              value={source}
              onChange={(e) => setSource(e.target.value as Source)}
            >
              <option value="combined">All data (operational + synthetic history)</option>
              <option value="operational">Demo operational only</option>
              <option value="historical">Demo historical only (synthetic)</option>
            </select>
          </Field>
        ) : null}
        {allData && firstDate ? (
          <Button
            variant="secondary"
            onClick={() => {
              setFrom(firstDate);
              setTo(today);
            }}
          >
            All dates
          </Button>
        ) : null}
        {isEmployee ? null : (
          <Button
            variant="secondary"
            onClick={() => {
              setFrom(today);
              setTo(today);
            }}
          >
            Today
          </Button>
        )}
        <Button
          variant="secondary"
          onClick={() =>
            void (inventoryTab
              ? queryClient.invalidateQueries({ queryKey: ['inventory-turnover'] })
              : summary.refetch())
          }
        >
          Refresh
        </Button>
        {!isEmployee && !inventoryTab && summary.data ? (
          <Button variant="secondary" onClick={exportCsv}>
            Export CSV
          </Button>
        ) : null}
      </form>

      {inventoryTab ? (
        <InventoryTurnoverPanel from={from} to={effectiveTo} locationIds={locationIds} source={source} />
      ) : summary.isPending ? (
        <Loading />
      ) : summary.error ? (
        <QueryError error={summary.error} onRetry={() => void summary.refetch()} />
      ) : (
        <>
          <p className="text-sm text-slate-700" data-testid="report-scope">
            Source: <span className="font-semibold">{summary.data.data_label}</span> · {summary.data.date_from} to{' '}
            {summary.data.date_to} ({summary.data.timezone}) · {summary.data.currency} · refreshed{' '}
            {formatDateTime(summary.data.refreshed_at)}
          </p>
          {current.id === 'sales' ? (
            <p className="text-xs text-slate-600">{summary.data.payments_note}</p>
          ) : summary.data.source === 'historical' ? (
            <p className="text-xs text-slate-600">
              Demo historical data holds sales only; cost, waste, stock and supplier figures show “—”.
            </p>
          ) : summary.data.source === 'combined' ? (
            <p className="text-xs text-slate-600">
              The synthetic history covers sales and cost of goods only. Waste, stock value and supplier figures come
              from operational records.
            </p>
          ) : null}
          {rows.length === 0 ? (
            <Empty>
              {current.id === 'accounting' && summary.data.locations.length > 0
                ? 'Accounting figures are shown only for the locations you manage.'
                : 'No locations in scope.'}
            </Empty>
          ) : (
            <ScrollRegion label={`${current.label} summary by location`}>
              <table className="w-full border-collapse bg-white text-sm">
                <thead>
                  <tr className="border-b border-slate-400 text-left">
                    <th className="p-2">Location</th>
                    {current.columns.map((c) => (
                      <th key={c.key} className="p-2">
                        {c.label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr
                      key={r.location_id}
                      className="border-b border-slate-200"
                      data-testid={`summary-${r.location_id}`}
                    >
                      <td className="p-2 font-semibold">
                        {r.location_name}
                        {r.access === 'summary' ? (
                          <span className="block text-xs font-normal">Sales totals only</span>
                        ) : null}
                      </td>
                      {current.columns.map((c) => (
                        <td key={c.key} className="p-2">
                          {cell(r, c.key, c.money)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </ScrollRegion>
          )}
        </>
      )}
    </section>
  );
}
