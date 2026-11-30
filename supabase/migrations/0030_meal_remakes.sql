-- 0030 Meal remakes and quality-failure reason codes (Returns & Exchanges).
--
-- A meal cannot be returned to stock, so a customer with a bad meal gets either
-- a refund (existing) or a remake. A remake is a new $0 order (100% discount,
-- manager-approved) for the chosen meals, sent to the kitchen with its own
-- pickup code. Its ingredients are issued like any order, so the remake shows
-- as cost with no revenue: the cost of the quality failure. The original order
-- is unchanged (no refund), and meal_remakes links the two.
--
-- Quality-failure reasons (undercooked/overcooked, cold, foreign object) are
-- added for both refunds and remakes; WRONG_ITEM and OTHER also apply to remakes.

alter table public.reason_codes drop constraint reason_codes_applies_to_valid;
alter table public.reason_codes add constraint reason_codes_applies_to_valid check (
  applies_to <@ array['waste', 'cancellation', 'refund', 'return', 'count', 'transfer', 'receiving', 'correction',
                      'remake']::text[]
  and cardinality(applies_to) > 0);

insert into public.reason_codes (code, description, applies_to, requires_note) values
  ('UNDERCOOKED', 'Undercooked or overcooked', array['refund', 'remake'], false),
  ('WRONG_TEMPERATURE', 'Cold or wrong temperature', array['refund', 'remake'], false),
  ('FOREIGN_OBJECT', 'Foreign object or contamination', array['refund', 'remake'], false)
on conflict (code) do nothing;

update public.reason_codes
   set applies_to = applies_to || array['remake']::text[]
 where code in ('WRONG_ITEM', 'OTHER') and not ('remake' = any (applies_to));

-- ---------------------------------------------------------------------------
-- Remake records (append-only)
-- ---------------------------------------------------------------------------
create table public.meal_remakes (
  remake_id uuid primary key default gen_random_uuid(),
  original_order_id uuid not null references public.orders (order_id) on delete restrict,
  remake_order_id uuid not null unique references public.orders (order_id) on delete restrict,
  location_id text not null references public.locations (location_id) on delete restrict,
  reason_code text not null references public.reason_codes (code) on delete restrict,
  note text,
  recorded_by text not null references public.employees (employee_id) on delete restrict,
  approved_by text not null references public.employees (employee_id) on delete restrict,
  recorded_at timestamptz not null default now(),
  request_key uuid
);
create index meal_remakes_original_idx on public.meal_remakes (original_order_id);
create index meal_remakes_location_idx on public.meal_remakes (location_id);
create index meal_remakes_reason_idx on public.meal_remakes (reason_code);
create index meal_remakes_recorded_by_idx on public.meal_remakes (recorded_by);
create index meal_remakes_approved_by_idx on public.meal_remakes (approved_by);

create table public.meal_remake_lines (
  remake_id uuid not null references public.meal_remakes (remake_id) on delete restrict,
  order_line_id uuid not null references public.order_lines (order_line_id) on delete restrict,
  item_id text not null,
  quantity integer not null check (quantity > 0),
  primary key (remake_id, order_line_id)
);
create index meal_remake_lines_order_line_idx on public.meal_remake_lines (order_line_id);

create trigger meal_remakes_append_only before update or delete on public.meal_remakes
  for each row execute function private.forbid_update_delete();
create trigger meal_remake_lines_append_only before update or delete on public.meal_remake_lines
  for each row execute function private.forbid_update_delete();

alter table public.meal_remakes enable row level security;
alter table public.meal_remake_lines enable row level security;
revoke all on table public.meal_remakes, public.meal_remake_lines from anon, authenticated;
grant select on table public.meal_remakes, public.meal_remake_lines to authenticated;
create policy meal_remakes_read on public.meal_remakes for select to authenticated
  using (location_id in (select private.accessible_location_ids()));
create policy meal_remake_lines_read on public.meal_remake_lines for select to authenticated
  using (exists (select 1 from public.meal_remakes m where m.remake_id = meal_remake_lines.remake_id
                 and m.location_id in (select private.accessible_location_ids())));

-- ---------------------------------------------------------------------------
-- Remake meals from a completed order
-- p_lines: [{order_line_id, quantity}] — meals only, at most what was sold minus earlier remakes.
-- ---------------------------------------------------------------------------
create function public.remake_meals(p_request_key uuid, p_order_id uuid, p_lines jsonb, p_reason_code text,
  p_note text default null, p_approver_employee_id text default null, p_pin text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor text := private.require_actor();
  v_order public.orders := private.order_for_staff(p_order_id);
  v_cached jsonb;
  v_approval jsonb;
  v_approver text;
  r record;
  v_line public.order_lines;
  v_prior bigint;
  v_new_lines jsonb := '[]'::jsonb;
  v_reason_text text;
  v_remake_order uuid;
  v_remake_id uuid;
begin
  v_cached := private.idem_begin(v_actor, 'remake_meals', p_request_key);
  if v_cached is not null then return v_cached; end if;
  perform private.require_posting_enabled();
  perform private.require_order_gates(v_order.location_id);
  select * into v_order from public.orders o where o.order_id = p_order_id for update;
  if v_order.status <> 'completed' then
    perform private.raise_error('invalid_state:' || v_order.status || '->remake');
  end if;
  perform private.require_reason(p_reason_code, 'remake', p_note);
  if p_lines is null or jsonb_typeof(p_lines) <> 'array' or jsonb_array_length(p_lines) = 0 then
    perform private.raise_error('validation:lines');
  end if;

  v_approval := private.resolve_approval(v_actor, v_order.location_id, p_approver_employee_id, p_pin);
  if v_approval ->> 'error' is not null then
    perform private.idem_abandon(v_actor, p_request_key);
    return jsonb_build_object('ok', false, 'error', v_approval ->> 'error');
  end if;
  v_approver := v_approval ->> 'approver';

  for r in select * from jsonb_to_recordset(p_lines) as x(order_line_id uuid, quantity integer) loop
    select * into v_line from public.order_lines l
    where l.order_line_id = r.order_line_id and l.order_id = v_order.order_id and l.revision = v_order.revision;
    if v_line.order_line_id is null then perform private.raise_error('validation:order_line'); end if;
    if v_line.item_type <> 'finished_dish' then
      perform private.raise_error('validation:only_meals_are_remade', jsonb_build_object('item_id', v_line.item_id));
    end if;
    select coalesce(sum(ml.quantity), 0) into v_prior
    from public.meal_remake_lines ml where ml.order_line_id = v_line.order_line_id;
    if r.quantity is null or r.quantity < 1 or v_prior + r.quantity > v_line.quantity then
      perform private.raise_error('validation:remake_exceeds_sold', jsonb_build_object('item_id', v_line.item_id,
        'sold', v_line.quantity, 'already_remade', v_prior));
    end if;
    v_new_lines := v_new_lines || jsonb_build_array(jsonb_build_object('item_id', v_line.item_id, 'quantity', r.quantity));
  end loop;

  select rc.description into v_reason_text from public.reason_codes rc where rc.code = p_reason_code;
  v_remake_order := private.accept_order_core(v_actor, p_request_key, v_order.location_id, v_new_lines,
    v_order.customer_id, v_order.pickup_name,
    'REMAKE of ' || v_order.order_number || ' (' || v_reason_text || ')'
      || coalesce(' - ' || nullif(btrim(p_note), ''), ''),
    100, 'Remake of ' || v_order.order_number || ': ' || v_reason_text, v_approver, 'pos', null);

  insert into public.meal_remakes (original_order_id, remake_order_id, location_id, reason_code, note, recorded_by,
    approved_by, request_key)
  values (v_order.order_id, v_remake_order, v_order.location_id, p_reason_code, nullif(btrim(p_note), ''), v_actor,
    v_approver, p_request_key)
  returning remake_id into v_remake_id;
  insert into public.meal_remake_lines (remake_id, order_line_id, item_id, quantity)
  select v_remake_id, x.order_line_id, l.item_id, x.quantity
  from jsonb_to_recordset(p_lines) as x(order_line_id uuid, quantity integer)
  join public.order_lines l on l.order_line_id = x.order_line_id;

  perform private.write_audit(v_actor, 'order.remake', 'order', v_order.order_id::text, v_order.location_id,
    p_request_key, null, jsonb_build_object('remake_order_id', v_remake_order, 'reason_code', p_reason_code),
    p_note, v_approver);
  return private.idem_finish(v_actor, p_request_key,
    private.order_result(v_remake_order, jsonb_build_object('remake_of', v_order.order_number)));
end;
$$;
revoke all on function public.remake_meals(uuid, uuid, jsonb, text, text, text, text) from public, anon;
grant execute on function public.remake_meals(uuid, uuid, jsonb, text, text, text, text) to authenticated;

-- ---------------------------------------------------------------------------
-- Order lookup for Refunds & returns: also report how many of each line were remade.
-- ---------------------------------------------------------------------------
create or replace function public.get_order_for_return(p_location_id text, p_lookup text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_order public.orders;
begin
  perform private.require_actor();
  perform private.require_location_role(p_location_id, array['employee', 'manager']);
  select * into v_order from public.orders o
  where o.location_id = p_location_id
    and (upper(o.order_number) = upper(btrim(p_lookup)) or upper(o.pickup_code) = upper(btrim(p_lookup)))
  order by o.accepted_at desc limit 1;
  if v_order.order_id is null then return null; end if;
  return jsonb_build_object(
    'order', private.order_result(v_order.order_id) || jsonb_build_object(
      'completed_business_date', v_order.completed_business_date,
      'customer_id', v_order.customer_id, 'pickup_name', v_order.pickup_name),
    'return_window_days', (select p.window_days from public.return_policy p),
    'refunded_cents', (select coalesce(sum(f.amount_cents), 0) from public.refunds f where f.order_id = v_order.order_id),
    'lines', coalesce((
      select jsonb_agg(jsonb_build_object(
        'order_line_id', l.order_line_id, 'line_no', l.line_no, 'item_id', l.item_id, 'name', i.name,
        'item_type', l.item_type, 'quantity', l.quantity, 'net_cents', l.net_cents, 'tax_cents', l.tax_cents,
        'refunded_quantity', (select coalesce(sum(rl.quantity), 0) from public.refund_lines rl
                              where rl.order_line_id = l.order_line_id),
        'refunded_net_cents', (select coalesce(sum(rl.net_cents), 0) from public.refund_lines rl
                               where rl.order_line_id = l.order_line_id),
        'returned_quantity', (select coalesce(sum(rt.quantity), 0) from public.return_lines rt
                              where rt.order_line_id = l.order_line_id),
        'remade_quantity', (select coalesce(sum(ml.quantity), 0) from public.meal_remake_lines ml
                            where ml.order_line_id = l.order_line_id))
        order by l.line_no)
      from public.order_lines l join public.items i on i.item_id = l.item_id
      where l.order_id = v_order.order_id and l.revision = v_order.revision), '[]'::jsonb));
end;
$$;

-- ---------------------------------------------------------------------------
-- Demo reset: clear remake records too (they reference orders, which the reset truncates).
-- ---------------------------------------------------------------------------
create or replace function private.reset_demo_data()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if private.data_mode() <> 'demo' then
    perform private.raise_error('forbidden:not_demo_database');
  end if;
  truncate table
    public.meal_remake_lines,
    public.meal_remakes,
    public.web_order_contacts,
    public.web_menu_content,
    public.web_ordering_settings,
    public.location_opening_hours,
    public.supplier_change_requests,
    public.forecast_overrides,
    public.time_corrections,
    public.break_intervals,
    public.time_entries,
    public.shifts,
    public.supplier_credit_reversals,
    public.supplier_payment_reversals,
    public.supplier_credits,
    public.supplier_payments,
    public.supplier_invoice_lines,
    public.supplier_invoices,
    public.exchanges,
    public.cogs_reversals,
    public.return_custody,
    public.refund_lines,
    public.refunds,
    public.return_lines,
    public.returns,
    public.return_policy,
    public.transfer_receipts,
    public.transfer_lines,
    public.transfer_requests,
    public.transfers,
    public.waste_report_lines,
    public.waste_reports,
    public.stock_count_lines,
    public.stock_counts,
    public.tenders,
    public.order_state_events,
    public.order_cancellation_waste,
    public.order_issue_costs,
    public.order_line_requirements,
    public.order_lines,
    public.reservation_allocations,
    public.orders,
    public.location_item_availability,
    public.receipt_lines,
    public.receipts,
    public.purchase_order_lines,
    public.purchase_orders,
    public.opening_count_lines,
    public.opening_counts,
    public.inventory_movements,
    public.stock_balances,
    public.item_valuation,
    public.lots,
    public.historical_sales_lines,
    public.historical_sales_orders,
    public.audit_log,
    public.pilot_setup_gates,
    public.memberships,
    public.location_item_prices,
    public.location_tax_rates,
    public.location_item_settings,
    public.location_closures,
    public.item_standard_costs,
    public.item_unit_conversions,
    public.supplier_items,
    public.recipe_components,
    public.recipe_versions,
    public.customers,
    public.items,
    public.suppliers,
    private.request_log,
    private.manager_pins,
    private.order_counters,
    public.employees;
  perform private.ensure_system_employees();
  perform private.ensure_base_gates();
  update public.app_settings set posting_enabled = false, posting_enabled_at = null, posting_enabled_by = null where singleton;
  perform private.write_audit(null, 'demo.reset', 'app_settings', 'singleton', null, null, null, null,
    null, null, 'operator_tooling');
end;
$$;
revoke all on function private.reset_demo_data() from public, anon, authenticated;

create or replace function public.get_schema_version()
returns integer
language sql
immutable
set search_path = ''
as $$
  select 30;
$$;
