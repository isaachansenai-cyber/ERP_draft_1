-- Supplier scorecard, demo PO history, add supplier, closed POs and periodic
-- review (0032): grants, RLS and pilot guards. The scorecard numbers are tested
-- through the API in tests/integration/demo/supplier-scorecard.test.ts. Fresh
-- pilot; rolls back.
begin;
create extension if not exists pgtap with schema extensions;
set search_path = public, extensions;

select plan(10);

select ok(public.get_schema_version() >= 32, 'schema version includes 0032 (015 checks the latest)');
select ok((select relrowsecurity from pg_class where oid = 'public.historical_purchase_orders'::regclass)
  and (select relrowsecurity from pg_class where oid = 'public.historical_purchase_order_lines'::regclass)
  and (select relrowsecurity from pg_class where oid = 'public.inventory_reviews'::regclass),
  'the new tables have row-level security');
select ok(has_function_privilege('authenticated', 'public.get_supplier_scorecard()', 'execute')
  and has_function_privilege('authenticated', 'public.create_supplier(uuid, text, text, text, text, integer, text)', 'execute')
  and has_function_privilege('authenticated', 'public.add_supplier_item(uuid, text, text, text, numeric, bigint, integer)', 'execute')
  and has_function_privilege('authenticated', 'public.get_closed_purchase_orders(text)', 'execute')
  and has_function_privilege('authenticated', 'public.record_inventory_review(uuid, text, text)', 'execute')
  and has_function_privilege('authenticated', 'public.get_inventory_review_status(text)', 'execute'),
  'signed-in staff reach the new functions (each checks the role)');
select ok(not has_function_privilege('anon', 'public.get_supplier_scorecard()', 'execute')
  and not has_function_privilege('anon', 'public.create_supplier(uuid, text, text, text, text, integer, text)', 'execute')
  and not has_function_privilege('anon', 'public.record_inventory_review(uuid, text, text)', 'execute'),
  'website visitors cannot reach them');
select ok(not has_function_privilege('authenticated', 'private.seed_demo_po_history()', 'execute')
  and not has_function_privilege('authenticated', 'private.demo_hash(text)', 'execute'),
  'the demo history builder is operator-only');
select is(private.seed_demo_po_history(), 0, 'a pilot database gets no synthetic PO history');
select throws_ok($$insert into public.historical_purchase_orders (po_number, dataset_id, location_id, supplier_id,
    order_date, quoted_lead_days, expected_date, received_date, terms_days, amount_cents, due_date)
  values ('HPO-X', 'demo-x', 'LOC-PRO', (select supplier_id from public.suppliers limit 1), '2026-05-01', 2,
          '2026-05-03', '2026-05-03', 30, 100, '2026-06-02')$$,
  'P0001', 'forbidden:synthetic_data_in_pilot', 'synthetic PO history cannot be written to a pilot database');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-0000000b0001","role":"authenticated"}', true);
select throws_ok($$select public.get_supplier_scorecard()$$, 'P0001', 'unauthorized',
  'an account without an employee gets no scorecard');
select throws_ok($$select public.create_supplier(gen_random_uuid(), 'New Supplier')$$, 'P0001', 'unauthorized',
  'an account without an employee cannot add a supplier');
select throws_ok($$select public.record_inventory_review(gen_random_uuid(), 'LOC-PRO')$$, 'P0001', 'unauthorized',
  'an account without an employee cannot record a review');
reset role;

select * from finish();
rollback;
