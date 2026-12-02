-- Edge-case fixes (0034, ADR 0055): the receipt-correction table's guards, the
-- API surface of the new functions and the reservation helpers. Behaviour on demo
-- data (price check, corrections, later pickups, expiry warnings, count alerts)
-- is tested through the API in tests/integration/demo/edge-case-fixes.test.ts.
-- Fresh pilot; rolls back.
begin;
create extension if not exists pgtap with schema extensions;
set search_path = public, extensions;

select plan(11);

select is(public.get_schema_version(), 34, 'schema version is the latest migration');
select ok((select relrowsecurity from pg_class where oid = 'public.receipt_corrections'::regclass),
  'receipt corrections have row-level security');
select ok(exists (select 1 from pg_trigger where tgrelid = 'public.receipt_corrections'::regclass
                    and tgname = 'receipt_corrections_append_only'),
  'receipt corrections are append-only');
select ok(not has_table_privilege('authenticated', 'public.receipt_corrections', 'insert')
  and not has_table_privilege('authenticated', 'public.receipt_corrections', 'update')
  and not has_table_privilege('authenticated', 'public.receipt_corrections', 'delete'),
  'nobody writes corrections through the API');
select ok(has_function_privilege('authenticated', 'public.correct_receipt_line(uuid, uuid, numeric, bigint, text, text)', 'execute')
  and has_function_privilege('authenticated', 'public.get_po_receipt_lines(uuid)', 'execute')
  and has_function_privilege('authenticated', 'public.get_count_variance_alerts(text, integer)', 'execute')
  and has_function_privilege('authenticated', 'public.get_expiry_warnings(text)', 'execute')
  and has_function_privilege('authenticated', 'public.receive_purchase_order(uuid, uuid, integer, text, jsonb, boolean, text, boolean)', 'execute'),
  'signed-in staff reach the new functions (each checks the role)');
select ok(not has_function_privilege('anon', 'public.correct_receipt_line(uuid, uuid, numeric, bigint, text, text)', 'execute')
  and not has_function_privilege('anon', 'public.get_count_variance_alerts(text, integer)', 'execute')
  and not has_function_privilege('anon', 'public.get_expiry_warnings(text)', 'execute'),
  'website visitors cannot reach them');
select ok(not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                       where n.nspname = 'public' and p.proname = 'receive_purchase_order' and p.pronargs = 7),
  'the old receiving signature is gone (one receiving function)');
select ok(not has_function_privilege('authenticated', 'private.receipt_line_effective(uuid)', 'execute')
  and not has_function_privilege('authenticated', 'private.reserve_fefo_until(uuid, text, text, numeric, text, date)', 'execute')
  and not has_function_privilege('authenticated', 'private.available_qty_until(text, text, date)', 'execute')
  and not has_function_privilege('authenticated', 'private.order_due_date(uuid)', 'execute'),
  'the helpers are internal');
select is(private.available_qty_until('LOC-PRO', 'ING-001', private.business_date() + 3), 0::numeric,
  'no stock in a fresh database');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-0000000b0001","role":"authenticated"}', true);
select throws_ok($$select public.get_count_variance_alerts('LOC-PRO')$$, 'P0001', 'unauthorized',
  'an account without an employee gets no count alerts');
select throws_ok($$select public.get_expiry_warnings('LOC-PRO')$$, 'P0001', 'unauthorized',
  'an account without an employee gets no expiry warnings');
reset role;

select * from finish();
rollback;
