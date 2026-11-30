-- Meal remakes (0030): reason codes, grants and RLS. Behavior is tested through
-- the API in tests/integration/demo/meal-remakes.test.ts. Fresh pilot; rolls back.
begin;
create extension if not exists pgtap with schema extensions;
set search_path = public, extensions;

select plan(7);

select ok(public.get_schema_version() >= 30, 'schema version includes 0030 (013 checks the latest)');
select is((select applies_to from public.reason_codes where code = 'UNDERCOOKED'), array['refund', 'remake']::text[],
  'UNDERCOOKED is a refund and remake reason');
select ok((select 'remake' = any (applies_to) from public.reason_codes where code = 'OTHER'),
  'OTHER also applies to remakes');
select ok(has_function_privilege('authenticated', 'public.remake_meals(uuid, uuid, jsonb, text, text, text, text)',
  'execute'), 'signed-in staff reach remake_meals (it checks the location role and approval)');
select ok(not has_function_privilege('anon', 'public.remake_meals(uuid, uuid, jsonb, text, text, text, text)',
  'execute'), 'website visitors cannot reach it');
select ok((select relrowsecurity from pg_class where oid = 'public.meal_remakes'::regclass)
  and (select relrowsecurity from pg_class where oid = 'public.meal_remake_lines'::regclass),
  'remake tables have row-level security');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-0000000b0001","role":"authenticated"}', true);
select throws_ok($$select public.remake_meals(gen_random_uuid(), gen_random_uuid(), '[]'::jsonb, 'UNDERCOOKED')$$,
  'P0001', 'unauthorized', 'an account without an employee is refused');
reset role;

select * from finish();
rollback;
