// Financial Dashboard → Inventory turnover (ADR 0054): the screen only formats what
// the server returns; "—" when turnover is not available; the CSV holds exactly the
// returned rows.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  coverageNote,
  daysText,
  money,
  times,
  turnoverCsv,
  type TurnoverMetrics,
  type TurnoverReport,
} from '../../src/lib/inventoryTurnover';

const callRpc = vi.fn();
vi.mock('../../src/lib/rpc', () => ({ callRpc: (...args: unknown[]) => callRpc(...args) }));
const { InventoryTurnoverPanel } = await import('../../src/pages/dashboard/InventoryTurnoverPanel');

const metrics = (over: Partial<TurnoverMetrics> = {}): TurnoverMetrics => ({
  days: 31,
  days_with_inventory: 31,
  bridged_days: 0,
  avg_inventory_cents: 85_612,
  cogs_cents: 256_200,
  turnover: 2.99,
  turnover_annualised: 35.3,
  days_on_hand: 10.4,
  ...over,
});

const report = (over: Partial<TurnoverReport> = {}): TurnoverReport => ({
  source: 'historical',
  data_label: 'demo historical (synthetic)',
  date_from: '2026-07-01',
  date_to: '2026-07-31',
  timezone: 'America/Denver',
  currency: 'USD',
  refreshed_at: '2026-12-01T18:00:00Z',
  method: 'Average inventory = mean of end-of-day stock value at cost.',
  total: metrics(),
  locations: [{ location_id: 'LOC-PRO', location_name: 'Provo', ...metrics() }],
  weeks: [
    {
      week_from: '2026-07-01',
      week_to: '2026-07-05',
      ...metrics({ days: 5, days_with_inventory: 5, turnover_annualised: 30.1 }),
    },
    {
      week_from: '2026-07-06',
      week_to: '2026-07-12',
      ...metrics({ days: 7, days_with_inventory: 7, turnover_annualised: 36.2 }),
    },
  ],
  ...over,
});

afterEach(() => {
  cleanup();
  callRpc.mockReset();
});

describe('formatting', () => {
  it('shows money, multiples and days, and "—" for missing values', () => {
    expect(money(85_612)).toBe('$856.12');
    expect(money(null)).toBe('—');
    expect(times(2.99)).toBe('2.99×');
    expect(times(35.3, 1)).toBe('35.3×');
    expect(times(null)).toBe('—');
    expect(daysText(10.4)).toBe('10.4 days');
    expect(daysText(null)).toBe('—');
  });

  it('explains when part of the period has no inventory data', () => {
    expect(coverageNote(metrics())).toBeNull();
    expect(coverageNote(metrics({ days_with_inventory: 20 }))).toMatch(/covers 20 of the 31 days/);
    expect(coverageNote(metrics({ days_with_inventory: 0 }))).toMatch(/no inventory data/);
  });

  it('the CSV holds the scope total, each location and each week', () => {
    const lines = turnoverCsv(report()).split('\n');
    expect(lines[0]).toMatch(/^row_type,location_id,location_name,period_from,period_to,days,/);
    expect(lines).toHaveLength(1 + 1 + 1 + 2);
    expect(lines[1]).toMatch(
      /^all_in_scope,,All locations in scope,2026-07-01,2026-07-31,31,31,0,85612,256200,2.99,35.3,10.4,/,
    );
    expect(lines[2]).toMatch(/^location,LOC-PRO,Provo,/);
    expect(lines[3]).toMatch(/^week,,All locations in scope,2026-07-01,2026-07-05,5,/);
  });
});

function renderPanel() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <InventoryTurnoverPanel from="2026-07-01" to="2026-07-31" locationIds={undefined} source="historical" />
    </QueryClientProvider>,
  );
}

describe('InventoryTurnoverPanel', () => {
  it('asks the server for the chosen period and shows tiles, locations and the weekly trend', async () => {
    callRpc.mockResolvedValue(report());
    renderPanel();
    const tiles = await screen.findByTestId('turnover-tiles');
    expect(callRpc).toHaveBeenCalledWith('get_inventory_turnover', {
      p_from: '2026-07-01',
      p_to: '2026-07-31',
      p_location_ids: undefined,
      p_source: 'historical',
    });
    expect(tiles.textContent).toContain('$856.12');
    expect(tiles.textContent).toContain('2.99×');
    expect(tiles.textContent).toContain('≈ 35.3× a year');
    expect(tiles.textContent).toContain('10.4 days');
    expect(screen.getByTestId('turnover-LOC-PRO').textContent).toContain('31 of 31');
    expect(screen.getByRole('img', { name: /Average inventory at cost by week/ })).toBeTruthy();
    expect(screen.getByRole('img', { name: /Inventory turnover, annualised by week/ })).toBeTruthy();
    expect(within(screen.getByTestId('turnover-weeks')).getAllByRole('row')).toHaveLength(3);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('shows "—" with the reason when the period is only partly covered', async () => {
    callRpc.mockResolvedValue(
      report({
        total: metrics({ days_with_inventory: 12, turnover: null, turnover_annualised: null, days_on_hand: null }),
      }),
    );
    renderPanel();
    const tiles = await screen.findByTestId('turnover-tiles');
    expect(screen.getByRole('status').textContent).toMatch(/covers 12 of the 31 days/);
    expect(within(tiles).getAllByText('—')).toHaveLength(2);
    expect(tiles.textContent).not.toContain('a year');
  });

  it('says when days were carried at the demo opening stock', async () => {
    callRpc.mockResolvedValue(report({ total: metrics({ bridged_days: 29 }) }));
    renderPanel();
    expect(await screen.findByText(/29 days between the end of the synthetic history/)).toBeTruthy();
  });

  it('the weekly chart reads out a hovered week', async () => {
    callRpc.mockResolvedValue(report());
    const { container } = renderPanel();
    await screen.findByTestId('turnover-tiles');
    const bands = container.querySelectorAll('svg rect[fill="transparent"]');
    fireEvent.mouseEnter(bands[bands.length - 1]!);
    expect(screen.getByText(/2026-07-06 – 2026-07-12: 36.2× a year/)).toBeTruthy();
  });
});
