import { formatCents } from './format';

// Shape of get_inventory_turnover (ADR 0054). Every figure comes from the server;
// the screen only formats it. Turnover and days on hand are null ("—") when part of
// the period has no inventory data, or for a zero denominator.

export interface TurnoverMetrics {
  days: number;
  days_with_inventory: number;
  /** Days carried at the demo opening stock between the history and the first stock movement. */
  bridged_days: number;
  avg_inventory_cents: number | null;
  cogs_cents: number;
  turnover: number | null;
  turnover_annualised: number | null;
  days_on_hand: number | null;
}

export interface TurnoverLocation extends TurnoverMetrics {
  location_id: string;
  location_name: string;
}

export interface TurnoverWeek extends TurnoverMetrics {
  week_from: string;
  week_to: string;
}

export interface TurnoverReport {
  source: 'combined' | 'operational' | 'historical';
  data_label: string;
  date_from: string;
  date_to: string;
  timezone: string;
  currency: string;
  refreshed_at: string;
  method: string;
  total: TurnoverMetrics;
  locations: TurnoverLocation[];
  weeks: TurnoverWeek[];
}

export const money = (cents: number | null | undefined): string =>
  cents === null || cents === undefined ? '—' : formatCents(Number(cents));

/** "3.12×" or "—". */
export const times = (x: number | null | undefined, digits = 2): string =>
  x === null || x === undefined ? '—' : `${Number(x).toFixed(digits)}×`;

/** "9.8 days" or "—". */
export const daysText = (x: number | null | undefined): string =>
  x === null || x === undefined ? '—' : `${Number(x).toFixed(1)} days`;

/** Why turnover shows "—", or null when every day of the period has inventory data. */
export function coverageNote(m: TurnoverMetrics): string | null {
  if (m.days_with_inventory >= m.days) return null;
  if (m.days_with_inventory === 0) return 'There is no inventory data for this period, so turnover is not available.';
  return (
    `Inventory data covers ${m.days_with_inventory} of the ${m.days} days in this period, so turnover and days ` +
    'on hand show “—”. Choose dates inside the covered range.'
  );
}

/** CSV of exactly what the server returned: all locations in scope, each location, then each week. */
export function turnoverCsv(r: TurnoverReport): string {
  const header = [
    'row_type',
    'location_id',
    'location_name',
    'period_from',
    'period_to',
    'days',
    'days_with_inventory',
    'bridged_days',
    'avg_inventory_cents',
    'cogs_cents',
    'turnover',
    'turnover_annualised',
    'days_on_hand',
    'data_source',
    'currency',
    'refreshed_at',
  ];
  const esc = (v: unknown) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const row = (type: string, id: string, name: string, from: string, to: string, m: TurnoverMetrics) =>
    [
      type,
      id,
      name,
      from,
      to,
      m.days,
      m.days_with_inventory,
      m.bridged_days,
      m.avg_inventory_cents,
      m.cogs_cents,
      m.turnover,
      m.turnover_annualised,
      m.days_on_hand,
      r.data_label,
      r.currency,
      r.refreshed_at,
    ]
      .map(esc)
      .join(',');
  return [
    header.join(','),
    row('all_in_scope', '', 'All locations in scope', r.date_from, r.date_to, r.total),
    ...r.locations.map((l) => row('location', l.location_id, l.location_name, r.date_from, r.date_to, l)),
    ...r.weeks.map((w) => row('week', '', 'All locations in scope', w.week_from, w.week_to, w)),
  ].join('\n');
}
