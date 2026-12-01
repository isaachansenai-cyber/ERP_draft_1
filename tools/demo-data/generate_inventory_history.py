#!/usr/bin/env python3
"""Synthetic daily inventory history for the demo (ADR 0054). DEMO ONLY.

Builds one end-of-day stock row per location, stocked item (40 ingredients and
2 retail sauces) and day for the sales-history window (2026-05-01..2026-10-31),
so average inventory, and with the history's COGS inventory turnover, can be
reported for the same period as the synthetic sales.

The data reconciles with what already exists:
  * usage = the ingredients the historical orders actually consumed
    (quantity sold x the recipe), so usage valued at cost equals the history's
    COGS, apart from cent rounding;
  * the last day (2026-10-31) closes at exactly the demo opening stock that
    the operational data starts from on 2026-11-01;
  * every day: closing = previous closing + receipts - usage - waste, never below 0;
  * values use the same unit costs as the history's COGS and the opening stock.

It runs backwards from the 2026-11-01 opening stock: going back a day adds that
day's usage and waste back on, and takes off a delivery whenever the stock
before it would otherwise sit above the item's normal band. Deliveries are
whole primary-supplier packs, arriving when the stock has fallen to between
safety stock and the reorder point (never below safety stock), the way a
reorder-point policy behaves forwards in time. No deliveries on Sundays.

Usage: python3 tools/demo-data/generate_inventory_history.py   (from the repo root)
Writes data/demo/historical_inventory_daily_demo.csv and
data/demo/inventory_history_method.json. Deterministic (seed 402).
"""
import csv
import json
import random
from collections import defaultdict
from datetime import date, timedelta
from decimal import ROUND_HALF_UP, Decimal as D
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SEED_FILE = ROOT / 'data/demo/demo_seed.json'
LINES_FILE = ROOT / 'data/demo/historical_order_lines_demo.csv'
OUT_CSV = ROOT / 'data/demo/historical_inventory_daily_demo.csv'
OUT_METHOD = ROOT / 'data/demo/inventory_history_method.json'

SEED = 402
DATASET_ID = 'demo-2026-v1'  # the demo dataset (app_settings.dataset_id); the history insert guard requires it
FIRST = date(2026, 5, 1)
LAST = date(2026, 10, 31)
PROVENANCE = 'synthetic_inventory_history; read-only; no inventory posting'

# Order cycle (days of average usage per delivery) by storage class; the pack size is the minimum.
CYCLE_DAYS = {'perishable': 4, 'dry': 14, 'retail': 21}
# Waste as a share of usage: daily random between 0 and 2x the mean.
WASTE_MEAN = {'perishable': D('0.015'), 'dry': D('0.003'), 'retail': D('0')}

Q6 = D('0.000001')


def q6(x):
    return D(x).quantize(Q6, rounding=ROUND_HALF_UP)


def cents(x):
    return int(D(x).quantize(D('1'), rounding=ROUND_HALF_UP))


def storage_class(item):
    if item['item_type'] == 'retail':
        return 'retail'
    return 'perishable' if item['storage_note'] == 'Refrigerated / frozen storage' else 'dry'


def main():
    rng = random.Random(SEED)
    seed = json.loads(SEED_FILE.read_text())
    items = {i['item_id']: i for i in seed['items']}
    bom = defaultdict(list)
    for r in seed['recipes']:
        bom[r['parent_item_id']].append((r['component_item_id'], D(str(r['quantity_per_serving']))))
    settings = {(s['location_id'], s['item_id']): s for s in seed['location_item_settings']}
    opening = {(o['location_id'], o['item_id']): o for o in seed['opening_inventory']}

    # Usage per (location, item, day) from the historical order lines.
    usage = defaultdict(D)
    history_cogs = defaultdict(int)  # (location, month) -> cents, as recorded on the lines
    with LINES_FILE.open() as f:
        for r in csv.DictReader(f):
            key_day = date.fromisoformat(r['business_date'])
            qty = D(r['quantity_fulfilled'])
            loc = r['location_id']
            history_cogs[(loc, key_day.strftime('%Y-%m'))] += int(r['historical_cogs_cents'])
            if r['item_id'] in bom:
                for comp, per in bom[r['item_id']]:
                    usage[(loc, comp, key_day)] += per * qty
            else:
                usage[(loc, r['item_id'], key_day)] += qty

    days = [FIRST + timedelta(n) for n in range((LAST - FIRST).days + 1)]
    rows = []
    stats = defaultdict(lambda: {'deliveries': 0, 'min_cover_days': None})
    for (loc, item_id), op in sorted(opening.items()):
        item = items[item_id]
        cls = storage_class(item)
        st = settings[(loc, item_id)]
        rop = D(str(st['reorder_point_base']))
        safety = D(str(st['safety_stock_base']))
        pack = D(str(item['purchase_pack_base_qty']))
        unit_cost = D(str(op['unit_cost']))
        avg_use = sum((usage[(loc, item_id, d)] for d in days), D(0)) / len(days)
        cycle = max(pack, (avg_use * CYCLE_DAYS[cls] / pack).to_integral_value(rounding='ROUND_CEILING') * pack)
        top = rop + cycle  # normal band: about safety stock .. reorder point + one order
        closing = D(str(op['quantity_base']))
        backwards = []
        for d in reversed(days):
            use = q6(usage[(loc, item_id, d)])
            waste = q6(use * WASTE_MEAN[cls] * D(str(round(rng.uniform(0, 2), 4)))) if use > 0 else D(0)
            before = closing + use + waste  # stock needed at the start of the day, before any delivery
            receipt = D(0)
            if before > top and d.weekday() != 6:
                # Arrives when stock has fallen to between safety stock and the reorder point: the most
                # whole packs that still leave at least that much on hand before the delivery.
                target = safety + (rop - safety) * D(str(round(rng.uniform(0.0, 1.0), 4)))
                packs = ((before - target) / pack).to_integral_value(rounding='ROUND_FLOOR')
                receipt = max(packs, 0) * pack
            backwards.append((d, closing, use, waste, receipt))
            closing = before - receipt
        opening_may = closing  # stock at the start of 2026-05-01
        prev = opening_may
        for d, close, use, waste, receipt in reversed(backwards):
            assert prev + receipt - use - waste == close, (loc, item_id, d)
            assert close >= 0, (loc, item_id, d)
            if receipt > 0:
                stats[(loc, item_id)]['deliveries'] += 1
            rows.append({
                'dataset_id': DATASET_ID,
                'business_date': d.isoformat(),
                'location_id': loc,
                'item_id': item_id,
                'opening_qty': str(q6(prev)),
                'receipts_qty': str(q6(receipt)),
                'usage_qty': str(q6(use)),
                'waste_qty': str(q6(waste)),
                'closing_qty': str(q6(close)),
                'unit_cost': str(unit_cost),
                'closing_value_cents': cents(close * unit_cost * 100),
                'provenance': PROVENANCE,
            })
            prev = close
        last_row = rows[-1]
        assert D(last_row['closing_qty']) == D(str(op['quantity_base'])), (loc, item_id)

    rows.sort(key=lambda r: (r['business_date'], r['location_id'], r['item_id']))
    with OUT_CSV.open('w', newline='') as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0].keys()))
        w.writeheader()
        w.writerows(rows)

    # Summary: average inventory value (mean of daily closing values), COGS, turnover, days on hand.
    value = defaultdict(int)  # (location, month) -> sum of daily closing value cents
    ndays = defaultdict(set)
    usage_value = defaultdict(D)
    waste_value = defaultdict(D)
    for r in rows:
        k = (r['location_id'], r['business_date'][:7])
        value[k] += r['closing_value_cents']
        ndays[k].add(r['business_date'])
        usage_value[k] += D(r['usage_qty']) * D(r['unit_cost']) * 100
        waste_value[k] += D(r['waste_qty']) * D(r['unit_cost']) * 100
    summary = []
    for k in sorted(value):
        n = len(ndays[k])
        avg = D(value[k]) / n
        cogs = history_cogs[k]
        summary.append({
            'location_id': k[0], 'month': k[1], 'days': n,
            'avg_inventory_cents': cents(avg),
            'history_cogs_cents': cogs,
            'usage_at_cost_cents': cents(usage_value[k]),
            'waste_at_cost_cents': cents(waste_value[k]),
            'turnover_in_period': float(round(D(cogs) / avg, 2)),
            'turnover_annualised': float(round(D(cogs) / avg * D(365) / n, 1)),
            'days_on_hand': float(round(avg / (D(cogs) / n), 1)),
        })
    method = {
        'dataset_id': DATASET_ID,
        'seed': SEED,
        'date_range': [FIRST.isoformat(), LAST.isoformat()],
        'rows': len(rows),
        'locations': 3,
        'items_per_location': 42,
        'grain': 'one end-of-day row per location, stocked item and day',
        'provenance': PROVENANCE,
        'method': [
            'usage = ingredients consumed by the historical orders (quantity sold x recipe version 1); retail items 1:1',
            'waste = usage x a daily random share (perishable mean 1.5%, dry 0.3%, retail 0)',
            'built backwards from the 2026-11-01 demo opening stock, which the 2026-10-31 closing equals exactly',
            'deliveries: whole primary-supplier packs, none on Sundays, arriving when the stock has fallen to between '
            'safety stock and the reorder point (rounded down to whole packs, so never below safety stock); '
            'one order covers about '
            + ', '.join(f'{v} days ({k})' for k, v in CYCLE_DAYS.items()) + ' of average usage, at least one pack',
            'value = closing quantity x the demo unit cost used for the history COGS and the opening stock',
        ],
        'checks': [
            'closing = opening + receipts - usage - waste on every row',
            'no negative stock',
            '2026-10-31 closing = 2026-11-01 demo opening stock for every location and item',
        ],
        'summary_by_location_month': summary,
    }
    OUT_METHOD.write_text(json.dumps(method, indent=2) + '\n')
    print(f'Wrote {OUT_CSV.relative_to(ROOT)} ({len(rows)} rows) and {OUT_METHOD.relative_to(ROOT)}')


if __name__ == '__main__':
    main()
