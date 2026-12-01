-- Demo history by default (0031): the 'combined' source is demo-only and the
-- new functions are granted correctly. Combined figures are checked against
-- operational + historical in tests/integration/demo/demo-history-default.test.ts.
-- Fresh pilot; rolls back.
begin;
create extension if not exists pgtap with schema extensions;
set search_path = public, extensions;

select plan(7);

select ok(public.get_schema_version() >= 31, 'schema version includes 0031 (014 checks the latest)');
select throws_ok($$select private.require_planning_source('combined')$$, 'P0001', 'validation:source',
  'the combined planning source is refused outside the demo');
select throws_ok($$select private.require_planning_source('everything')$$, 'P0001', 'validation:source',
  'unknown planning sources are refused');
select lives_ok($$select private.require_planning_source('operational')$$, 'the operational source is still accepted');
select ok(not has_function_privilege('authenticated', 'private.sales_summary_combined(date, date, text[])', 'execute'),
  'signed-in users cannot call the combined summary builder directly');
select ok(has_function_privilege('authenticated', 'public.get_report_date_range()', 'execute'),
  'signed-in staff reach get_report_date_range (it checks the role)');
select ok(not has_function_privilege('anon', 'public.get_report_date_range()', 'execute'),
  'website visitors cannot reach get_report_date_range');

select * from finish();
rollback;
