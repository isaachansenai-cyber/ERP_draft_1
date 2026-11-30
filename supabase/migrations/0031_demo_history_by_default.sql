-- 0031 Demo history shown by default (ADR 0049).
-- Adds a 'combined' data source (operational + synthetic demo history) to the
-- sales summary and the planning reads. Demo databases only: in pilot mode the
-- combined source is refused exactly like 'historical'. Nothing is copied into
-- operational tables; the history stays in historical_sales_* (CLAUDE.md §4).

create or replace function private.daily_sales(p_location_id text, p_source text, p_from date, p_to date)
returns table (item_id text, business_date date, qty numeric)
language sql
stable
security definer
set search_path = ''
as $$
  select l.item_id, o.completed_business_date, sum(l.quantity)::numeric
  from public.orders o join public.order_lines l on l.order_id = o.order_id and l.revision = o.revision
  where p_source in ('operational', 'combined') and o.location_id = p_location_id and o.status = 'completed'
    and o.completed_business_date between p_from and p_to
  group by l.item_id, o.completed_business_date
  union all
  select h.item_id, h.business_date, sum(h.quantity_fulfilled)::numeric
  from public.historical_sales_lines h
  where p_source in ('historical', 'combined') and h.location_id = p_location_id and h.business_date between p_from and p_to
  group by h.item_id, h.business_date;
$$;

create or replace function private.history_range(p_location_id text, p_source text, p_as_of date)
returns table (first_date date, last_date date)
language sql
stable
security definer
set search_path = ''
as $$
  with op as (
    select min(o.completed_business_date) as first_date from public.orders o
    where p_source in ('operational', 'combined') and o.location_id = p_location_id
      and o.status = 'completed' and o.completed_business_date < p_as_of
  ), hist as (
    select min(h.business_date) as first_date, max(h.business_date) as last_date from public.historical_sales_orders h
    where p_source in ('historical', 'combined') and h.location_id = p_location_id and h.business_date < p_as_of
  )
  select case when p_source = 'operational' then op.first_date
              when p_source = 'historical' then hist.first_date
              else least(op.first_date, hist.first_date) end,
         case when p_source = 'historical' then least(p_as_of - 1, hist.last_date)
              else p_as_of - 1 end
  from op, hist;
$$;

create or replace function private.require_planning_source(p_source text)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_source not in ('operational', 'historical', 'combined') then perform private.raise_error('validation:source'); end if;
  if p_source in ('historical', 'combined') and private.data_mode() <> 'demo' then
    perform private.raise_error('validation:source', jsonb_build_object('reason', 'synthetic history exists only in the demo project'));
  end if;
end;
$$;

create or replace function public.get_demand_forecast(p_location_id text, p_as_of date default null, p_days integer default 14,
  p_source text default 'operational')
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_as_of date := coalesce(p_as_of, private.business_date());
begin
  perform private.require_actor();
  perform private.require_location_role(p_location_id, array['manager']);
  perform private.require_planning_source(p_source);
  if p_days not between 1 and 28 then perform private.raise_error('validation:days'); end if;
  return jsonb_build_object(
    'location_id', p_location_id, 'as_of', v_as_of, 'days', p_days, 'source', p_source,
    'data_label', case when p_source = 'historical' then 'demo historical (synthetic)'
                       when p_source = 'combined' then 'demo operational + historical (synthetic)'
                       when private.data_mode() = 'demo' then 'demo operational' else 'pilot operational' end,
    'timezone', 'America/Denver', 'refreshed_at', now(),
    'history', (select jsonb_build_object('first_date', r.first_date, 'last_date', r.last_date)
                from private.history_range(p_location_id, p_source, v_as_of) r),
    'items', coalesce((
      select jsonb_agg(jsonb_build_object('item_id', x.item_id, 'name', i.name, 'item_type', x.item_type, 'days', x.days)
        order by x.item_type, x.item_id)
      from (select f.item_id, f.item_type, jsonb_agg(jsonb_build_object('date', f.business_date, 'method', f.method,
              'observations', f.observations, 'window_from', f.window_from, 'window_to', f.window_to,
              'base_qty', f.base_qty::text, 'override_qty', f.override_qty, 'override_reason', f.override_reason,
              'forecast_qty', f.forecast_qty::text, 'fulfilled_qty', f.fulfilled_qty, 'in_progress_qty', f.in_progress_qty,
              'accepted_qty', f.accepted_qty, 'residual_qty', f.residual_qty::text) order by f.business_date) as days
            from private.forecast_rows(p_location_id, v_as_of, p_days, p_source) f
            group by f.item_id, f.item_type) x
      join public.items i on i.item_id = x.item_id), '[]'::jsonb));
end;
$$;

create or replace function public.get_replenishment_plan(p_location_id text, p_days integer default 14, p_source text default 'operational')
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_today date := private.business_date();
begin
  perform private.require_actor();
  perform private.require_location_role(p_location_id, array['manager']);
  perform private.require_planning_source(p_source);
  if p_days not between 1 and 28 then perform private.raise_error('validation:days'); end if;
  return (
    with fc as (select * from private.forecast_rows(p_location_id, v_today, p_days, p_source)),
    req as (
      select c.component_item_id as item_id, f.business_date as d, sum(f.residual_qty * c.quantity_per_serving) as qty,
             bool_or(f.residual_qty is null) as missing
      from fc f
      join public.recipe_versions v on v.parent_item_id = f.item_id and v.status = 'active'
      join public.recipe_components c on c.recipe_version_id = v.recipe_version_id
      group by c.component_item_id, f.business_date
      union all
      select f.item_id, f.business_date, coalesce(f.residual_qty, 0), f.residual_qty is null
      from fc f where f.item_type = 'retail'),
    open_po as (
      select l.item_id, po.po_id, po.po_number, po.expected_date,
             (l.ordered_packs - l.received_packs - l.cancelled_packs) * l.pack_base_qty as qty
      from public.purchase_orders po join public.purchase_order_lines l on l.po_id = po.po_id
      where po.location_id = p_location_id and po.status in ('submitted', 'partially_received')
        and l.ordered_packs - l.received_packs - l.cancelled_packs > 0),
    stock_items as (
      select distinct x.item_id from (
        select r.item_id from req r where r.qty > 0
        union select o.item_id from open_po o
        union select s.item_id from public.location_item_settings s
              where s.location_id = p_location_id and s.reorder_applicable and s.reorder_point_base is not null) x),
    days as (select (v_today + g)::date as d from generate_series(0, p_days - 1) g),
    grid as (
      select s.item_id, d.d,
        coalesce((select sum(o.qty) from open_po o where o.item_id = s.item_id and o.expected_date = d.d), 0) as receipts,
        coalesce((select sum(r.qty) from req r where r.item_id = s.item_id and r.d = d.d), 0) as requirement,
        coalesce((select bool_or(r.missing) from req r where r.item_id = s.item_id and r.d = d.d), false) as missing
      from stock_items s cross join days d),
    proj as (
      select g.*, private.available_qty(p_location_id, g.item_id)
               + sum(g.receipts - g.requirement) over (partition by g.item_id order by g.d) as projected
      from grid g),
    summary as (
      select p.item_id,
        jsonb_agg(jsonb_build_object('date', p.d, 'receipts', p.receipts::text, 'requirement', round(p.requirement, 6)::text,
          'projected', round(p.projected, 6)::text, 'forecast_missing', p.missing) order by p.d) as days,
        min(p.projected) as min_projected, sum(p.requirement) as total_req, bool_or(p.missing) as any_missing
      from proj p group by p.item_id)
    select jsonb_build_object(
      'location_id', p_location_id, 'as_of', v_today, 'days', p_days, 'source', p_source,
      'data_label', case when p_source = 'historical' then 'demand from demo historical (synthetic)'
                         when p_source = 'combined' then 'demand from demo operational + historical (synthetic)'
                         when private.data_mode() = 'demo' then 'demo operational' else 'pilot operational' end,
      'timezone', 'America/Denver', 'refreshed_at', now(),
      'items', coalesce(jsonb_agg(z.j order by (z.j ->> 'shortage_date') nulls last, z.j ->> 'item_id'), '[]'::jsonb))
    from (
      select jsonb_build_object(
        'item_id', s.item_id, 'name', i.name, 'base_unit', i.base_unit, 'requires_use_by', i.requires_use_by,
        'available_now', private.available_qty(p_location_id, s.item_id)::text,
        'safety_stock', st.safety_stock_base::text, 'reorder_point', st.reorder_point_base::text,
        'suggested_reorder_point', round(s.total_req / p_days * coalesce(si.procurement_lead_days, i.procurement_lead_days, 0)
                                          + coalesce(st.safety_stock_base, 0), 3)::text,
        'lead_days', coalesce(si.procurement_lead_days, i.procurement_lead_days),
        'lead_time_basis', coalesce(si.lead_time_basis, i.lead_time_basis),
        'supplier_id', si.supplier_id, 'supplier_item_id', si.supplier_item_id, 'pack_base_qty', si.pack_base_qty::text,
        'days', s.days, 'forecast_missing', s.any_missing,
        'shortage_date', sh.d,
        'proposed_order_date', sh.d - coalesce(si.procurement_lead_days, i.procurement_lead_days, 0),
        'proposed_order_late', sh.d is not null and sh.d - coalesce(si.procurement_lead_days, i.procurement_lead_days, 0) < v_today,
        'proposed_quantity', case when sh.d is not null then
            (case when si.pack_base_qty is not null
                  then ceil((coalesce(st.safety_stock_base, 0) - s.min_projected) / si.pack_base_qty) * si.pack_base_qty
                  else ceil(coalesce(st.safety_stock_base, 0) - s.min_projected) end)::text end,
        'proposed_packs', case when sh.d is not null and si.pack_base_qty is not null then
            ceil((coalesce(st.safety_stock_base, 0) - s.min_projected) / si.pack_base_qty)::text end,
        'late_receipts', coalesce((select jsonb_agg(jsonb_build_object('po_number', o.po_number, 'expected_date', o.expected_date,
            'quantity', o.qty::text)) from open_po o where o.item_id = s.item_id and (o.expected_date is null or o.expected_date < v_today)), '[]'::jsonb),
        'below_reorder_point_date', (select min(p.d) from proj p where p.item_id = s.item_id and st.reorder_point_base is not null
                                       and p.projected < st.reorder_point_base)) as j
      from summary s
      join public.items i on i.item_id = s.item_id
      left join public.location_item_settings st on st.location_id = p_location_id and st.item_id = s.item_id
      left join public.supplier_items si on si.item_id = s.item_id and si.is_primary and si.archived_at is null
      left join lateral (select min(p.d) as d from proj p where p.item_id = s.item_id and p.projected < coalesce(st.safety_stock_base, 0)) sh on true
    ) z);
end;
$$;

create or replace function public.get_eoq_inputs(p_location_id text, p_item_id text, p_source text default 'operational')
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_today date := private.business_date();
  v_from date := private.business_date() - 180;
  v_first date;
  v_last date;
  v_open integer;
  v_total numeric;
  v_d numeric;
  v_status text;
  v_settings public.location_item_settings;
  v_si public.supplier_items;
  v_eoq jsonb;
  v_effective_d numeric;
begin
  perform private.require_actor();
  perform private.require_location_role(p_location_id, array['manager']);
  perform private.require_planning_source(p_source);
  if not exists (select 1 from public.items i where i.item_id = p_item_id and i.is_purchasable) then
    perform private.raise_error('validation:item_not_stocked');
  end if;
  select r.first_date, r.last_date into v_first, v_last from private.history_range(p_location_id, p_source, v_today) r;
  select count(*) into v_open
  from generate_series(greatest(v_from, coalesce(v_first, v_today)), coalesce(v_last, v_today - 1), interval '1 day') g
  where v_first is not null
    and not exists (select 1 from public.location_closures c where c.location_id = p_location_id and c.business_date = g::date);
  v_total := 0;
  if p_source in ('operational', 'combined') then
    select v_total + coalesce(sum(case when l.item_id = p_item_id then l.quantity::numeric else 0 end), 0)
           + coalesce(sum((select sum(q.required_qty) from public.order_line_requirements q
                           where q.order_line_id = l.order_line_id and q.component_item_id = p_item_id)), 0)
      into v_total
    from public.orders o join public.order_lines l on l.order_id = o.order_id and l.revision = o.revision
    where o.location_id = p_location_id and o.status = 'completed' and o.completed_business_date between v_from and v_today - 1;
  end if;
  if p_source in ('historical', 'combined') then
    select v_total + coalesce(sum(case when h.item_id = p_item_id then h.quantity_fulfilled::numeric
                             else h.quantity_fulfilled * coalesce((select c.quantity_per_serving from public.recipe_versions v
                               join public.recipe_components c on c.recipe_version_id = v.recipe_version_id
                               where v.parent_item_id = h.item_id and v.status = 'active' and c.component_item_id = p_item_id), 0) end), 0)
      into v_total
    from public.historical_sales_lines h
    where h.location_id = p_location_id and h.business_date between v_from and v_today - 1;
  end if;
  if v_open < 28 then
    v_status := 'insufficient';
  else
    v_status := 'estimated';
    v_d := v_total / v_open * 365;
  end if;
  select * into v_settings from public.location_item_settings s where s.location_id = p_location_id and s.item_id = p_item_id;
  select * into v_si from public.supplier_items s where s.item_id = p_item_id and s.is_primary and s.archived_at is null;
  v_effective_d := coalesce(v_settings.annual_demand_override_base, v_d);
  if v_effective_d is not null and v_settings.ordering_cost_cents is not null and coalesce(v_settings.annual_holding_cost_per_base, 0) > 0 then
    v_eoq := public.calculate_eoq(v_effective_d, v_settings.ordering_cost_cents, v_settings.annual_holding_cost_per_base,
      v_si.pack_base_qty, null, v_settings.max_cover_days);
  end if;
  return jsonb_build_object(
    'location_id', p_location_id, 'item_id', p_item_id, 'source', p_source,
    'data_label', case when p_source = 'historical' then 'demo historical (synthetic)'
                       when p_source = 'combined' then 'demo operational + historical (synthetic)'
                       when private.data_mode() = 'demo' then 'demo operational' else 'pilot operational' end,
    'window_from', v_from, 'window_to', v_today - 1, 'open_days_observed', v_open, 'fulfilled_use', round(v_total, 6)::text,
    'demand_status', v_status, 'estimated_annual_demand', round(v_d, 3)::text,
    'annual_demand_override', v_settings.annual_demand_override_base::text,
    'annual_demand_used', round(v_effective_d, 3)::text,
    'annual_demand_source', case when v_settings.annual_demand_override_base is not null then 'manager input'
                                 when v_d is not null then 'estimated' else null end,
    'settings', case when v_settings.item_id is not null then jsonb_build_object(
        'reorder_point', v_settings.reorder_point_base::text, 'safety_stock', v_settings.safety_stock_base::text,
        'ordering_cost_cents', v_settings.ordering_cost_cents, 'holding_cost', v_settings.annual_holding_cost_per_base::text,
        'max_cover_days', v_settings.max_cover_days, 'provenance', v_settings.provenance,
        'approved_at', v_settings.approved_at, 'approved_by', v_settings.approved_by,
        'units', jsonb_build_object('quantity', v_settings.quantity_unit_basis, 'ordering_cost', v_settings.ordering_cost_unit,
          'holding_cost', v_settings.holding_cost_unit, 'annual_demand', v_settings.annual_demand_unit)) end,
    'pack_base_qty', v_si.pack_base_qty::text, 'lead_days', v_si.procurement_lead_days, 'lead_time_basis', v_si.lead_time_basis,
    'eoq', v_eoq);
end;
$$;

-- ---------------------------------------------------------------------------
-- Sales summary: 'combined' = operational + synthetic history (demo only).
-- Built from the two existing summaries so each figure keeps its tested
-- definition: counts and money add up; averages are recomputed; figures that
-- exist only for operational data (stock value, payables, fulfilment time,
-- waste breakdown, low stock) come from the operational summary.
-- ---------------------------------------------------------------------------
create function private.sales_summary_combined(p_from date, p_to date, p_location_ids text[])
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_op jsonb := private.sales_summary_core(p_from, p_to, p_location_ids, 'operational');
  v_hist jsonb := private.sales_summary_core(p_from, p_to, p_location_ids, 'historical');
  v_rows jsonb;
begin
  select coalesce(jsonb_agg(m.row order by m.location_id), '[]'::jsonb) into v_rows
  from (
    select o.value ->> 'location_id' as location_id,
           (select jsonb_object_agg(k.key,
                     case
                       when k.key in ('average_fulfillment_minutes', 'fulfillment_samples') then
                         case when k.key = 'fulfillment_samples' then o.value -> 'completed_orders' else k.value end
                       when k.key = 'average_order_value_cents' then
                         case when coalesce((o.value ->> 'completed_orders')::bigint, 0)
                                   + coalesce((h.value ->> 'completed_orders')::bigint, 0) > 0
                              then to_jsonb(round(((o.value ->> 'net_sales_cents')::numeric
                                                   + coalesce((h.value ->> 'net_sales_cents')::numeric, 0))
                                                  / ((o.value ->> 'completed_orders')::bigint
                                                     + coalesce((h.value ->> 'completed_orders')::bigint, 0))))
                              else 'null'::jsonb end
                       when jsonb_typeof(k.value) = 'number' and jsonb_typeof(h.value -> k.key) = 'number' then
                         to_jsonb(k.value::text::numeric + (h.value ->> k.key)::numeric)
                       else k.value
                     end)
            from jsonb_each(o.value) k) as row
    from jsonb_array_elements(v_op -> 'locations') o
    left join jsonb_array_elements(v_hist -> 'locations') h on h.value ->> 'location_id' = o.value ->> 'location_id'
  ) m;

  return jsonb_build_object(
    'source', 'combined',
    'data_label', 'demo operational + historical (synthetic; history covers sales only)',
    'date_from', p_from, 'date_to', p_to, 'timezone', 'America/Denver', 'currency', 'USD',
    'refreshed_at', now(),
    'payments_note', v_op ->> 'payments_note',
    'locations', v_rows);
end;
$$;
revoke all on function private.sales_summary_combined(date, date, text[]) from public, anon, authenticated;

create or replace function public.get_sales_summary(p_from date, p_to date, p_location_ids text[] default null,
  p_source text default 'operational')
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.require_actor();
  if not private.is_owner_or_manager() then
    perform private.raise_error('unauthorized', jsonb_build_object('reason', 'sales_summary_managers_only'));
  end if;
  if p_source = 'combined' then
    if private.data_mode() <> 'demo' then
      perform private.raise_error('validation:source', jsonb_build_object('reason', 'historical demo data exists only in the demo project'));
    end if;
    return private.sales_summary_combined(p_from, p_to, p_location_ids);
  end if;
  return private.sales_summary_core(p_from, p_to, p_location_ids, p_source);
end;
$$;

-- First and last business dates with sales data (operational and, in demo,
-- synthetic history) so report screens can default to "all data".
create function public.get_report_date_range()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_demo boolean := private.data_mode() = 'demo';
begin
  perform private.require_actor();
  if not private.is_owner_or_manager() then
    perform private.raise_error('unauthorized', jsonb_build_object('reason', 'managers_only'));
  end if;
  return jsonb_build_object(
    'first_date', least(
      (select min(o.completed_business_date) from public.orders o where o.status = 'completed'),
      case when v_demo then (select min(h.business_date) from public.historical_sales_orders h) end),
    'history_first_date', case when v_demo then (select min(h.business_date) from public.historical_sales_orders h) end,
    'history_last_date', case when v_demo then (select max(h.business_date) from public.historical_sales_orders h) end,
    'today', private.business_date());
end;
$$;
revoke all on function public.get_report_date_range() from public, anon;
grant execute on function public.get_report_date_range() to authenticated;

create or replace function public.get_schema_version()
returns integer
language sql
immutable
set search_path = ''
as $$
  select 31;
$$;
