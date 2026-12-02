-- Inventory turnover (0033, ADR 0054): the synthetic stock history table's guards,
-- the API surface and the turnover arithmetic. The demo figures (history import,
-- reconciliation with COGS, manager scope) are tested through the API in
-- tests/integration/demo/inventory-turnover.test.ts. Fresh pilot; rolls back.
begin;
create extension if not exists pgtap with schema extensions;
set search_path = public, extensions;

select plan(14);

select ok(public.get_schema_version() >= 33, 'schema version includes 0033 (016 checks the latest)');
select ok((select relrowsecurity from pg_class where oid = 'public.historical_inventory_daily'::regclass),
  'the stock history table has row-level security');
select ok(has_function_privilege('authenticated', 'public.get_inventory_turnover(date, date, text[], text)', 'execute')
  and not has_function_privilege('anon', 'public.get_inventory_turnover(date, date, text[], text)', 'execute'),
  'signed-in staff reach the turnover report (it checks the role); website visitors cannot');
select ok(not has_function_privilege('authenticated', 'private.inventory_value_daily(text[], date, date, text)', 'execute')
  and not has_function_privilege('authenticated', 'private.cogs_daily(text[], date, date, text)', 'execute')
  and not has_function_privilege('authenticated', 'private.turnover_metrics(numeric, numeric, integer, integer, integer)', 'execute'),
  'the building blocks are internal');
select ok(not has_table_privilege('authenticated', 'public.historical_inventory_daily', 'insert')
  and not has_table_privilege('authenticated', 'public.historical_inventory_daily', 'update')
  and not has_table_privilege('authenticated', 'public.historical_inventory_daily', 'delete'),
  'nobody writes the stock history through the API');
select throws_ok($$insert into public.historical_inventory_daily (dataset_id, business_date, location_id, item_id,
    opening_qty, receipts_qty, usage_qty, waste_qty, closing_qty, unit_cost, closing_value_cents, provenance)
  values ('demo-x', '2026-05-01', 'LOC-PRO', (select item_id from public.items limit 1), 10, 0, 2, 0, 8, 1, 800,
          'synthetic_inventory_history')$$,
  'P0001', 'forbidden:synthetic_data_in_pilot', 'synthetic stock history cannot be written to a pilot database');

-- Turnover arithmetic: average inventory $1,000, COGS $3,000 over 30 fully covered days.
select is(private.turnover_metrics(100000, 300000, 30, 30) ->> 'turnover', '3.00', 'turnover = COGS / average inventory');
select is(private.turnover_metrics(100000, 300000, 30, 30) ->> 'turnover_annualised', '36.5',
  'annualised = turnover x 365 / days');
select is(private.turnover_metrics(100000, 300000, 30, 30) ->> 'days_on_hand', '10.0',
  'days on hand = average inventory / COGS per day');
select is(private.turnover_metrics(100000.4, 300000.6, 30, 30) -> 'avg_inventory_cents', '100000'::jsonb,
  'money is rounded to whole cents');
select ok(private.turnover_metrics(100000, 300000, 30, 20) -> 'turnover' = 'null'::jsonb
  and private.turnover_metrics(100000, 300000, 30, 20) -> 'days_on_hand' = 'null'::jsonb
  and private.turnover_metrics(100000, 300000, 30, 20) -> 'avg_inventory_cents' = '100000'::jsonb,
  'turnover and days on hand are "—" when part of the period has no inventory data');
select ok(private.turnover_metrics(100000, 0, 30, 30) ->> 'turnover' = '0.00'
  and private.turnover_metrics(100000, 0, 30, 30) -> 'days_on_hand' = 'null'::jsonb,
  'no COGS: turnover 0, days on hand "—" (zero denominator)');
select ok(private.turnover_metrics(null, 0, 30, 0) -> 'turnover' = 'null'::jsonb
  and private.turnover_metrics(null, 0, 30, 0) -> 'avg_inventory_cents' = 'null'::jsonb,
  'no inventory at all: everything "—"');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-0000000b0001","role":"authenticated"}', true);
select throws_ok($$select public.get_inventory_turnover('2026-05-01', '2026-05-31')$$, 'P0001', 'unauthorized',
  'an account without an employee gets no turnover report');
reset role;

select * from finish();
rollback;
