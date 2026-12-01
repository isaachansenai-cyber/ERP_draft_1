import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Button, Empty, Loading, QueryError, ScrollRegion } from '../../components/ui';
import { formatDateTime } from '../../lib/format';
import {
  coverageNote,
  daysText,
  money,
  times,
  turnoverCsv,
  type TurnoverReport,
  type TurnoverWeek,
} from '../../lib/inventoryTurnover';
import { callRpc } from '../../lib/rpc';

// Financial Dashboard → Inventory turnover (ADR 0054): average inventory at cost,
// COGS, turnover and days on hand for the chosen period, locations and data source,
// with a weekly trend. Owner: every location; managers: their own locations only.

export function InventoryTurnoverPanel({
  from,
  to,
  locationIds,
  source,
}: {
  from: string;
  to: string;
  locationIds: string[] | undefined;
  source: 'combined' | 'operational' | 'historical';
}) {
  const report = useQuery({
    queryKey: ['inventory-turnover', from, to, locationIds?.join(','), source],
    enabled: Boolean(from && to),
    queryFn: () =>
      callRpc<TurnoverReport>('get_inventory_turnover', {
        p_from: from,
        p_to: to,
        p_location_ids: locationIds,
        p_source: source,
      }),
  });

  if (report.isPending) return <Loading />;
  if (report.error) return <QueryError error={report.error} onRetry={() => void report.refetch()} />;
  const r = report.data;
  const note = coverageNote(r.total);

  function exportCsv() {
    const blob = new Blob([turnoverCsv(r)], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `inventory-turnover-${r.source}-${r.date_from}-${r.date_to}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  return (
    <div className="flex flex-col gap-4" data-testid="inventory-turnover">
      <div className="flex flex-wrap items-start gap-3">
        <p className="mr-auto text-sm text-slate-700" data-testid="turnover-scope">
          Source: <span className="font-semibold">{r.data_label}</span> · {r.date_from} to {r.date_to} ({r.timezone}) ·{' '}
          {r.currency} · refreshed {formatDateTime(r.refreshed_at)}
        </p>
        <Button variant="secondary" onClick={exportCsv}>
          Export CSV
        </Button>
      </div>
      {note ? (
        <p role="status" className="rounded-md border-l-4 border-amber-600 bg-amber-50 p-3 text-sm text-amber-950">
          {note}
        </p>
      ) : null}
      {r.total.bridged_days > 0 ? (
        <p className="text-xs text-slate-600">
          {r.total.bridged_days} day{r.total.bridged_days === 1 ? '' : 's'} between the end of the synthetic history and
          the first recorded stock movement use the demo opening stock (nothing moved in between).
        </p>
      ) : null}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4" data-testid="turnover-tiles">
        <Tile label="Average inventory (at cost)" value={money(r.total.avg_inventory_cents)} />
        <Tile label="Cost of goods sold" value={money(r.total.cogs_cents)} />
        <Tile
          label="Inventory turnover"
          value={times(r.total.turnover)}
          sub={r.total.turnover_annualised === null ? undefined : `≈ ${times(r.total.turnover_annualised, 1)} a year`}
        />
        <Tile label="Days of inventory on hand" value={daysText(r.total.days_on_hand)} />
      </div>
      <p className="text-xs text-slate-600">{r.method}</p>

      {r.locations.length === 0 ? (
        <Empty>No locations in scope.</Empty>
      ) : (
        <ScrollRegion label="Inventory turnover by location">
          <table className="w-full border-collapse bg-white text-sm">
            <thead>
              <tr className="border-b border-slate-400 text-left">
                <th className="p-2">Location</th>
                <th className="p-2">Avg inventory</th>
                <th className="p-2">COGS</th>
                <th className="p-2">Turnover</th>
                <th className="p-2">Annualised</th>
                <th className="p-2">Days on hand</th>
                <th className="p-2">Days with inventory</th>
              </tr>
            </thead>
            <tbody>
              {r.locations.map((l) => (
                <tr key={l.location_id} className="border-b border-slate-200" data-testid={`turnover-${l.location_id}`}>
                  <td className="p-2 font-semibold">{l.location_name}</td>
                  <td className="p-2">{money(l.avg_inventory_cents)}</td>
                  <td className="p-2">{money(l.cogs_cents)}</td>
                  <td className="p-2">{times(l.turnover)}</td>
                  <td className="p-2">{times(l.turnover_annualised, 1)}</td>
                  <td className="p-2">{daysText(l.days_on_hand)}</td>
                  <td className="p-2">
                    {l.days_with_inventory} of {l.days}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </ScrollRegion>
      )}

      {r.weeks.length > 1 ? (
        <section aria-labelledby="turnover-trend" className="flex flex-col gap-3">
          <h2 id="turnover-trend" className="text-lg font-bold">
            Weekly trend (all locations in scope)
          </h2>
          <div className="grid gap-4 lg:grid-cols-2">
            <WeeklyChart
              title="Average inventory at cost"
              kind="bar"
              weeks={r.weeks}
              value={(w) => (w.avg_inventory_cents === null ? null : w.avg_inventory_cents / 100)}
              format={(v) => money(Math.round(v * 100))}
              axisFormat={(v) => `$${Math.round(v).toLocaleString('en-US')}`}
            />
            <WeeklyChart
              title="Inventory turnover, annualised"
              kind="line"
              weeks={r.weeks}
              value={(w) => w.turnover_annualised}
              format={(v) => `${v.toFixed(1)}× a year`}
              axisFormat={(v) => `${Math.round(v)}×`}
            />
          </div>
          <details className="rounded-md border border-slate-300 bg-white p-2">
            <summary className="min-h-11 cursor-pointer py-2 text-sm font-semibold">Weekly figures (table)</summary>
            <ScrollRegion label="Weekly inventory turnover">
              <table className="w-full border-collapse text-sm" data-testid="turnover-weeks">
                <thead>
                  <tr className="border-b border-slate-400 text-left">
                    <th className="p-2">Week</th>
                    <th className="p-2">Avg inventory</th>
                    <th className="p-2">COGS</th>
                    <th className="p-2">Turnover</th>
                    <th className="p-2">Annualised</th>
                    <th className="p-2">Days on hand</th>
                  </tr>
                </thead>
                <tbody>
                  {r.weeks.map((w) => (
                    <tr key={w.week_from} className="border-b border-slate-200">
                      <td className="p-2">
                        {w.week_from} – {w.week_to}
                      </td>
                      <td className="p-2">{money(w.avg_inventory_cents)}</td>
                      <td className="p-2">{money(w.cogs_cents)}</td>
                      <td className="p-2">{times(w.turnover)}</td>
                      <td className="p-2">{times(w.turnover_annualised, 1)}</td>
                      <td className="p-2">{daysText(w.days_on_hand)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </ScrollRegion>
          </details>
        </section>
      ) : null}
    </div>
  );
}

function Tile({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-lg border border-slate-300 bg-white p-3">
      <p className="text-xs font-semibold uppercase tracking-wide text-slate-600">{label}</p>
      <p className="mt-1 text-2xl font-bold text-slate-950">{value}</p>
      {sub ? <p className="text-sm text-slate-700">{sub}</p> : null}
    </div>
  );
}

const W = 560;
const H = 200;
const PAD = { left: 56, right: 12, top: 12, bottom: 28 };
const ACCENT = '#A83B25'; // brand brick (emerald-700 in the Tailwind theme)

/** One series per chart (never two scales on one chart): bars or a line, with a hover readout. */
function WeeklyChart({
  title,
  kind,
  weeks,
  value,
  format,
  axisFormat,
}: {
  title: string;
  kind: 'bar' | 'line';
  weeks: TurnoverWeek[];
  value: (w: TurnoverWeek) => number | null;
  format: (v: number) => string;
  axisFormat: (v: number) => string;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const values = weeks.map(value);
  const max = Math.max(0, ...values.filter((v): v is number => v !== null));
  const top = niceCeil(max);
  const plotW = W - PAD.left - PAD.right;
  const plotH = H - PAD.top - PAD.bottom;
  const band = plotW / weeks.length;
  const x = (i: number) => PAD.left + band * i + band / 2;
  const y = (v: number) => PAD.top + plotH * (1 - (top ? v / top : 0));
  const ticks = [0, top / 2, top];
  const monthStarts = weeks
    .map((w, i) => ({ i, label: monthLabel(w.week_from, i === 0 ? null : weeks[i - 1]!.week_from) }))
    .filter((m) => m.label);
  const segments: string[] = [];
  let current = '';
  values.forEach((v, i) => {
    if (v === null) {
      if (current) segments.push(current);
      current = '';
    } else current += `${current ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
  });
  if (current) segments.push(current);
  const shown = hover === null ? null : weeks[hover]!;

  return (
    <figure className="rounded-lg border border-slate-300 bg-white p-3">
      <figcaption className="flex flex-wrap items-baseline gap-2 text-sm font-semibold text-slate-900">
        <span className="mr-auto">{title}</span>
        <span className="text-xs font-normal text-slate-700" aria-live="polite">
          {shown
            ? `${shown.week_from} – ${shown.week_to}: ${values[hover!] === null ? '—' : format(values[hover!]!)}`
            : 'Hover or tap a week'}
        </span>
      </figcaption>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="mt-2 h-auto w-full"
        role="img"
        aria-label={`${title} by week; the weekly figures table below has the values`}
        onMouseLeave={() => setHover(null)}
      >
        {ticks.map((t) => (
          <g key={t}>
            <line x1={PAD.left} x2={W - PAD.right} y1={y(t)} y2={y(t)} stroke="#e2e8f0" strokeWidth={1} />
            <text x={PAD.left - 6} y={y(t) + 4} textAnchor="end" fontSize="11" fill="#475569">
              {axisFormat(t)}
            </text>
          </g>
        ))}
        {monthStarts.map((m) => (
          <text key={m.i} x={x(m.i)} y={H - 8} textAnchor="middle" fontSize="11" fill="#475569">
            {m.label}
          </text>
        ))}
        {kind === 'bar'
          ? values.map((v, i) =>
              v === null ? null : (
                <path
                  key={i}
                  d={roundedBar(PAD.left + band * i + 1, y(v), Math.max(1, band - 2), y(0) - y(v))}
                  fill={ACCENT}
                  opacity={hover === null || hover === i ? 1 : 0.55}
                />
              ),
            )
          : segments.map((d) => <path key={d} d={d} fill="none" stroke={ACCENT} strokeWidth={2} />)}
        {kind === 'line' && hover !== null && values[hover] !== null ? (
          <circle cx={x(hover)} cy={y(values[hover]!)} r={4} fill={ACCENT} stroke="#fff" strokeWidth={2} />
        ) : null}
        {hover !== null ? (
          <line
            x1={x(hover)}
            x2={x(hover)}
            y1={PAD.top}
            y2={PAD.top + plotH}
            stroke="#94a3b8"
            strokeWidth={1}
            strokeDasharray="3 3"
          />
        ) : null}
        {weeks.map((w, i) => (
          <rect
            key={w.week_from}
            x={PAD.left + band * i}
            y={PAD.top}
            width={band}
            height={plotH}
            fill="transparent"
            onMouseEnter={() => setHover(i)}
            onClick={() => setHover(i)}
          />
        ))}
      </svg>
    </figure>
  );
}

/** A bar with 4 px rounded top corners, anchored square to the baseline. */
function roundedBar(x: number, y: number, w: number, h: number): string {
  const r = Math.min(4, w / 2, h);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

function niceCeil(v: number): number {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

/** Month name on the first week of each month ("May"), else null. */
function monthLabel(weekFrom: string, previous: string | null): string | null {
  if (previous !== null && previous.slice(0, 7) === weekFrom.slice(0, 7)) return null;
  return new Date(`${weekFrom}T12:00:00Z`).toLocaleString('en-US', { month: 'short', timeZone: 'UTC' });
}
