-- 0034 Fixes for the three riskiest edge cases (ADR 0055).
--
-- 1. Unrecorded usage ("ghost stock"): count variance alerts. Posted stock-count
--    lines from the last days whose counted quantity differs from the expected
--    (system) quantity by more than 10% are listed for managers to investigate.
-- 2. A receipt keyed with the wrong cost or pack count:
--    a. price check at receiving: a pack cost more than 50% above or below the
--       purchase order's pack cost must be acknowledged explicitly (like an
--       over-receipt) and is recorded in the audit log;
--    b. receipt correction: a manager corrects a posted receipt line (packs and/or
--       pack cost) with a linked correction record and ledger movements. The
--       original receipt line is never edited; stock, the weighted-average cost,
--       the PO's received packs and invoice matching all use the corrected values.
--       Only stock still in that lot can be taken back; cost already issued stays
--       in past COGS and is reported on the correction.
-- 3. A reserved lot expiring before cooking: an order with a later pickup date
--    (website) reserves only lots still good on the pickup day, and the kitchen
--    gets early warnings for accepted orders whose reserved lots expire soon.

-- ---------------------------------------------------------------------------
-- 1. Count variance alerts
-- ---------------------------------------------------------------------------
create function public.get_count_variance_alerts(p_location_id text default null, p_days integer default 14)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_managed text[] := array(select private.managed_location_ids());
  v_targets text[];
begin
  perform private.require_actor();
  if cardinality(v_managed) = 0 then
    perform private.raise_error('unauthorized', jsonb_build_object('reason', 'count_alerts_managers_only'));
  end if;
  if p_days is null or p_days not between 1 and 90 then perform private.raise_error('validation:days'); end if;
  v_targets := case when p_location_id is null then v_managed else array[p_location_id] end;
  if not (v_targets <@ v_managed) then
    perform private.raise_error('unauthorized', jsonb_build_object('reason', 'location_not_managed'));
  end if;
  return jsonb_build_object(
    'threshold_pct', 10,
    'days', p_days,
    'rule', 'counted differs from the expected (system) quantity by more than 10%, or anything counted where none was expected',
    'alerts', coalesce((
      select jsonb_agg(jsonb_build_object(
               'count_id', x.count_id, 'location_id', x.location_id, 'item_id', x.item_id, 'name', x.name,
               'base_unit', x.base_unit, 'counted_on', x.counted_on, 'counted_by', x.counted_by,
               'expected_qty', x.expected::text, 'counted_qty', x.counted::text, 'variance', x.variance::text,
               'variance_pct', case when x.expected > 0 then round(100 * x.variance / x.expected, 1) end,
               'variance_value_cents', round(x.value * 100)::bigint)
             order by abs(x.value) desc, x.counted_on desc, x.item_id)
      from (
        select c.count_id, c.location_id, l.item_id, i.name, i.base_unit,
               private.business_date(c.posted_at) as counted_on, e.display_name as counted_by,
               sum(l.expected_qty) as expected, sum(l.counted_qty) as counted, sum(l.variance) as variance,
               sum(l.variance * coalesce(l.unit_cost, 0)) as value
        from public.stock_counts c
        join public.stock_count_lines l on l.count_id = c.count_id
        join public.items i on i.item_id = l.item_id
        left join public.employees e on e.employee_id = c.posted_by
        where c.status = 'posted' and c.location_id = any (v_targets)
          and c.posted_at >= now() - make_interval(days => p_days)
        group by c.count_id, c.location_id, l.item_id, i.name, i.base_unit, c.posted_at, e.display_name
        having sum(l.variance) <> 0
           and (sum(l.expected_qty) = 0 or abs(sum(l.variance)) > 0.10 * sum(l.expected_qty))
      ) x), '[]'::jsonb));
end;
$$;
revoke all on function public.get_count_variance_alerts(text, integer) from public, anon;
grant execute on function public.get_count_variance_alerts(text, integer) to authenticated;

-- ---------------------------------------------------------------------------
-- 2a. Price check at receiving (adds p_acknowledge_price_check)
-- ---------------------------------------------------------------------------
drop function public.receive_purchase_order(uuid, uuid, integer, text, jsonb, boolean, text);

create function public.receive_purchase_order(p_request_key uuid, p_po_id uuid, p_expected_version integer,
  p_packing_slip_ref text, p_lines jsonb, p_acknowledge_over_receipt boolean default false, p_note text default null,
  p_acknowledge_price_check boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor text := private.require_actor();
  v_cached jsonb;
  v_po public.purchase_orders;
  v_receipt public.receipts;
  v_pl public.purchase_order_lines;
  v_item public.items;
  v_line record;
  v_plan jsonb := '[]'::jsonb;
  v_no integer := 0;
  v_base numeric;
  v_packs numeric;
  v_unit_cost numeric;
  v_over boolean;
  v_any_over boolean := false;
  v_price_off boolean;
  v_any_price_off boolean := false;
  v_lot_id uuid;
  v_movement uuid;
  v_open_left boolean;
  v_new_status text;
  v_pilot boolean := private.data_mode() = 'pilot';
  v_result jsonb;
begin
  select * into v_po from public.purchase_orders p where p.po_id = p_po_id;
  if v_po.po_id is null then perform private.raise_error('validation:unknown_purchase_order'); end if;
  perform private.require_location_role(v_po.location_id, array['manager']);
  v_cached := private.idem_begin(v_actor, 'receive_purchase_order', p_request_key);
  if v_cached is not null then return v_cached; end if;
  if v_pilot then perform private.require_gate('perishables_confirmed'); end if;

  select * into v_po from public.purchase_orders p where p.po_id = p_po_id for update;
  if v_po.version <> p_expected_version then perform private.raise_error('conflict:stale_version'); end if;
  if v_po.status not in ('submitted', 'partially_received') then
    perform private.raise_error('invalid_state:' || v_po.status || '->received');
  end if;
  if p_lines is null or jsonb_typeof(p_lines) <> 'array' or jsonb_array_length(p_lines) = 0 then
    perform private.raise_error('validation:lines');
  end if;
  if (select count(distinct x ->> 'po_line_id') from jsonb_array_elements(p_lines) x) <> jsonb_array_length(p_lines) then
    perform private.raise_error('validation:duplicate_po_line');
  end if;
  if p_packing_slip_ref is not null and exists (
      select 1 from public.receipts r where r.supplier_id = v_po.supplier_id
        and lower(btrim(r.packing_slip_ref)) = lower(btrim(p_packing_slip_ref))) then
    perform private.raise_error('duplicate_business_key:packing_slip_ref');
  end if;

  -- Pass 1: validate, convert and cost every line; detect over-receipt and prices far from the PO.
  for v_line in
    select * from jsonb_to_recordset(p_lines) as x(po_line_id uuid, packs numeric, quantity numeric, unit text,
      pack_cost_cents bigint, supplier_lot text, use_by_date date)
  loop
    v_no := v_no + 1;
    select * into v_pl from public.purchase_order_lines l where l.po_line_id = v_line.po_line_id and l.po_id = p_po_id for update;
    if v_pl.po_line_id is null then perform private.raise_error('validation:po_line', jsonb_build_object('line_no', v_no)); end if;
    select * into v_item from public.items i where i.item_id = v_pl.item_id;
    if (v_line.packs is null) = (v_line.quantity is null) then
      perform private.raise_error('validation:quantity_or_packs', jsonb_build_object('line_no', v_no, 'rule', 'give packs or quantity+unit'));
    end if;
    if v_line.packs is not null then
      if v_line.packs <= 0 then perform private.raise_error('validation:packs', jsonb_build_object('line_no', v_no)); end if;
      perform private.require_gate('pack_conversions_verified', v_pl.supplier_item_id::text);
      v_packs := v_line.packs;
      v_base := round(v_line.packs * v_pl.pack_base_qty, 6);
    else
      if v_line.quantity <= 0 then perform private.raise_error('validation:quantity', jsonb_build_object('line_no', v_no)); end if;
      v_base := private.convert_to_base(v_pl.item_id, v_line.quantity, coalesce(v_line.unit, v_item.base_unit));
      v_packs := round(v_base / v_pl.pack_base_qty, 6);
    end if;
    if v_pilot and v_item.requires_use_by and v_line.use_by_date is null then
      perform private.raise_error('validation:use_by_required', jsonb_build_object('item_id', v_pl.item_id));
    end if;
    if v_line.pack_cost_cents is not null and v_line.pack_cost_cents < 0 then
      perform private.raise_error('validation:pack_cost_cents', jsonb_build_object('line_no', v_no));
    end if;
    v_unit_cost := round(coalesce(v_line.pack_cost_cents, v_pl.pack_cost_cents) / 100.0 / v_pl.pack_base_qty, 8);
    v_over := v_pl.received_packs + v_packs > v_pl.ordered_packs;
    v_any_over := v_any_over or v_over;
    -- Price check: an actual pack cost more than 50% above or below the PO's pack cost.
    v_price_off := v_line.pack_cost_cents is not null and v_pl.pack_cost_cents > 0
      and (v_line.pack_cost_cents > 1.5 * v_pl.pack_cost_cents or v_line.pack_cost_cents < 0.5 * v_pl.pack_cost_cents);
    v_any_price_off := v_any_price_off or v_price_off;
    v_plan := v_plan || jsonb_build_array(jsonb_build_object(
      'line_no', v_no, 'po_line_id', v_pl.po_line_id, 'item_id', v_pl.item_id, 'packs', v_packs, 'base', v_base,
      'unit_cost', v_unit_cost, 'over', v_over, 'pack_base_qty', v_pl.pack_base_qty,
      'entered_quantity', coalesce(v_line.packs, v_line.quantity),
      'entered_unit', case when v_line.packs is not null then 'pack' else coalesce(v_line.unit, v_item.base_unit) end,
      'supplier_lot', nullif(btrim(v_line.supplier_lot), ''), 'use_by_date', v_line.use_by_date,
      'ordered_packs', v_pl.ordered_packs, 'received_packs', v_pl.received_packs,
      'price_off', v_price_off, 'po_pack_cost_cents', v_pl.pack_cost_cents, 'entered_pack_cost_cents', v_line.pack_cost_cents));
  end loop;

  if v_any_over and not coalesce(p_acknowledge_over_receipt, false) then
    perform private.raise_error('validation:over_receipt_requires_acknowledgement',
      jsonb_build_object('lines', (select jsonb_agg(jsonb_build_object('item_id', e ->> 'item_id',
        'ordered_packs', e -> 'ordered_packs', 'already_received_packs', e -> 'received_packs', 'this_receipt_packs', e -> 'packs'))
        from jsonb_array_elements(v_plan) e where (e ->> 'over')::boolean)));
  end if;
  if v_any_price_off and not coalesce(p_acknowledge_price_check, false) then
    perform private.raise_error('validation:price_check_requires_acknowledgement',
      jsonb_build_object('rule', 'actual pack cost more than 50% above or below the purchase order',
        'lines', (select jsonb_agg(jsonb_build_object('item_id', e ->> 'item_id',
          'po_pack_cost_cents', e -> 'po_pack_cost_cents', 'entered_pack_cost_cents', e -> 'entered_pack_cost_cents'))
          from jsonb_array_elements(v_plan) e where (e ->> 'price_off')::boolean)));
  end if;

  -- Pass 2: post the receipt, lots, valuation, movements and PO progress.
  insert into public.receipts (receipt_number, location_id, supplier_id, po_id, packing_slip_ref, received_by,
    over_receipt_acknowledged_by, request_key, note)
  values ('RC-' || (select l.short_code from public.locations l where l.location_id = v_po.location_id) || '-'
            || lpad(nextval('private.receipt_number_seq')::text, 6, '0'),
          v_po.location_id, v_po.supplier_id, p_po_id, nullif(btrim(p_packing_slip_ref), ''), v_actor,
          case when v_any_over then v_actor end, p_request_key, p_note)
  returning * into v_receipt;

  for v_line in
    select * from jsonb_to_recordset(v_plan) as x(line_no integer, po_line_id uuid, item_id text, packs numeric, base numeric,
      unit_cost numeric, over boolean, pack_base_qty numeric, entered_quantity numeric, entered_unit text,
      supplier_lot text, use_by_date date)
    order by x.line_no
  loop
    insert into public.lots (location_id, item_id, lot_code, supplier_lot, use_by_date, source_type, source_id, created_by)
    values (v_po.location_id, v_line.item_id, v_receipt.receipt_number || '-' || v_line.line_no,
            v_line.supplier_lot, v_line.use_by_date, 'receipt', v_receipt.receipt_id, v_actor)
    returning lot_id into v_lot_id;

    perform private.value_incoming(v_po.location_id, v_line.item_id, v_line.base, v_line.unit_cost);
    v_movement := private.post_movement(v_po.location_id, v_line.item_id, v_lot_id, 'sellable', v_line.base,
      v_line.unit_cost, 'receipt', case when v_line.over then 'RECEIVING_ERROR' end, 'receipt', v_receipt.receipt_id,
      null, p_request_key, v_actor, case when v_line.over then v_actor end);

    insert into public.receipt_lines (receipt_id, line_no, po_line_id, item_id, entered_quantity, entered_unit,
      packs_equivalent, pack_base_qty_snapshot, base_quantity, unit_cost, lot_id, supplier_lot, use_by_date, over_receipt, movement_id)
    values (v_receipt.receipt_id, v_line.line_no, v_line.po_line_id, v_line.item_id, v_line.entered_quantity, v_line.entered_unit,
            v_line.packs, v_line.pack_base_qty, v_line.base, v_line.unit_cost, v_lot_id, v_line.supplier_lot,
            v_line.use_by_date, v_line.over, v_movement);

    update public.purchase_order_lines set received_packs = received_packs + v_line.packs where po_line_id = v_line.po_line_id;
  end loop;

  v_open_left := exists (select 1 from public.purchase_order_lines l where l.po_id = p_po_id and l.received_packs < l.ordered_packs);
  v_new_status := case when v_open_left then 'partially_received' else 'received' end;
  update public.purchase_orders
     set status = v_new_status, version = version + 1, closed_at = case when v_open_left then null else now() end
   where po_id = p_po_id;

  perform private.write_audit(v_actor, case when v_any_over then 'receipt.post_over_receipt' else 'receipt.post' end,
    'receipt', v_receipt.receipt_id::text, v_po.location_id, p_request_key, null,
    jsonb_build_object('receipt_number', v_receipt.receipt_number, 'po_number', v_po.po_number, 'lines', v_no,
      'over_receipt_acknowledged', v_any_over, 'price_check_acknowledged', v_any_price_off,
      'price_check_lines', (select jsonb_agg(jsonb_build_object('item_id', e ->> 'item_id',
          'po_pack_cost_cents', e -> 'po_pack_cost_cents', 'entered_pack_cost_cents', e -> 'entered_pack_cost_cents'))
          from jsonb_array_elements(v_plan) e where (e ->> 'price_off')::boolean)),
    p_note, case when v_any_over or v_any_price_off then v_actor end);
  v_result := jsonb_build_object('ok', true, 'receipt_id', v_receipt.receipt_id, 'receipt_number', v_receipt.receipt_number,
    'po_status', v_new_status, 'po_version', v_po.version + 1, 'over_receipt', v_any_over,
    'price_check_acknowledged', v_any_price_off);
  return private.idem_finish(v_actor, p_request_key, v_result);
end;
$$;
revoke all on function public.receive_purchase_order(uuid, uuid, integer, text, jsonb, boolean, text, boolean) from public, anon;
grant execute on function public.receive_purchase_order(uuid, uuid, integer, text, jsonb, boolean, text, boolean) to authenticated;

-- ---------------------------------------------------------------------------
-- 2b. Receipt corrections
-- ---------------------------------------------------------------------------
create table public.receipt_corrections (
  correction_id uuid primary key default gen_random_uuid(),
  receipt_line_id uuid not null references public.receipt_lines (receipt_line_id) on delete restrict,
  receipt_id uuid not null references public.receipts (receipt_id) on delete restrict,
  location_id text not null references public.locations (location_id) on delete restrict,
  item_id text not null references public.items (item_id) on delete restrict,
  lot_id uuid not null references public.lots (lot_id) on delete restrict,
  from_base_quantity numeric(18, 6) not null check (from_base_quantity > 0),
  to_base_quantity numeric(18, 6) not null check (to_base_quantity > 0),
  from_unit_cost numeric(18, 8) not null check (from_unit_cost >= 0),
  to_unit_cost numeric(18, 8) not null check (to_unit_cost >= 0),
  lot_remaining_before numeric(18, 6) not null check (lot_remaining_before >= 0),
  inventory_value_change_cents bigint not null,
  already_issued_qty numeric(18, 6) not null check (already_issued_qty >= 0),
  already_issued_cost_difference_cents bigint not null,
  reason_code text not null references public.reason_codes (code) on delete restrict,
  note text not null check (length(btrim(note)) >= 3),
  corrected_by text not null references public.employees (employee_id) on delete restrict,
  corrected_at timestamptz not null default now(),
  request_key uuid,
  check (from_base_quantity <> to_base_quantity or from_unit_cost <> to_unit_cost)
);
create index receipt_corrections_line on public.receipt_corrections (receipt_line_id, corrected_at);

create trigger receipt_corrections_append_only
  before update or delete on public.receipt_corrections
  for each row execute function private.forbid_update_delete();

alter table public.receipt_corrections enable row level security;
revoke all on table public.receipt_corrections from anon, authenticated;
grant select on table public.receipt_corrections to authenticated;
create policy receipt_corrections_read on public.receipt_corrections for select to authenticated
  using (location_id in (select private.managed_location_ids()));

-- The quantity and unit cost a receipt line stands at now: its latest correction, or as received.
create function private.receipt_line_effective(p_receipt_line_id uuid, out base_quantity numeric, out unit_cost numeric)
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(c.to_base_quantity, l.base_quantity), coalesce(c.to_unit_cost, l.unit_cost)
  from public.receipt_lines l
  left join lateral (
    select x.to_base_quantity, x.to_unit_cost from public.receipt_corrections x
    where x.receipt_line_id = l.receipt_line_id order by x.corrected_at desc, x.correction_id desc limit 1) c on true
  where l.receipt_line_id = p_receipt_line_id;
$$;
revoke all on function private.receipt_line_effective(uuid) from public, anon, authenticated;

create function public.correct_receipt_line(p_request_key uuid, p_receipt_line_id uuid, p_packs numeric default null,
  p_pack_cost_cents bigint default null, p_reason_code text default 'RECEIVING_ERROR', p_note text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor text := private.require_actor();
  v_cached jsonb;
  v_rl public.receipt_lines;
  v_rc public.receipts;
  v_reason public.reason_codes;
  v_pack numeric;
  v_q0 numeric;
  v_c0 numeric;
  v_q1 numeric;
  v_c1 numeric;
  v_dq numeric;
  v_remaining numeric;
  v_reserved numeric;
  v_used numeric;
  v_value_change numeric;
  v_val public.item_valuation;
  v_new_qty numeric;
  v_new_value numeric;
  v_correction uuid := gen_random_uuid();
  v_po public.purchase_orders;
  v_open_left boolean;
  v_result jsonb;
begin
  select * into v_rl from public.receipt_lines l where l.receipt_line_id = p_receipt_line_id;
  if v_rl.receipt_line_id is null then perform private.raise_error('validation:unknown_receipt_line'); end if;
  select * into v_rc from public.receipts r where r.receipt_id = v_rl.receipt_id;
  perform private.require_location_role(v_rc.location_id, array['manager']);
  v_cached := private.idem_begin(v_actor, 'correct_receipt_line', p_request_key);
  if v_cached is not null then return v_cached; end if;

  select * into v_reason from public.reason_codes c where c.code = p_reason_code;
  if v_reason.code is null or not ('receiving' = any (v_reason.applies_to) or 'correction' = any (v_reason.applies_to)) then
    perform private.raise_error('validation:reason_code');
  end if;
  if p_note is null or length(btrim(p_note)) < 3 then perform private.raise_error('validation:note_required'); end if;
  if p_packs is not null and p_packs <= 0 then perform private.raise_error('validation:packs'); end if;
  if p_pack_cost_cents is not null and p_pack_cost_cents < 0 then perform private.raise_error('validation:pack_cost_cents'); end if;

  -- Lock the stock rows for this item, then work from the line's current (effective) figures.
  perform private.lock_stock(v_rc.location_id, array[v_rl.item_id]);
  perform 1 from public.receipt_corrections c where c.receipt_line_id = p_receipt_line_id for update;
  select e.base_quantity, e.unit_cost into v_q0, v_c0 from private.receipt_line_effective(p_receipt_line_id) e;
  v_pack := coalesce(v_rl.pack_base_qty_snapshot, v_q0);
  v_q1 := coalesce(round(p_packs * v_pack, 6), v_q0);
  v_c1 := coalesce(round(p_pack_cost_cents / 100.0 / v_pack, 8), v_c0);
  if v_q1 = v_q0 and v_c1 = v_c0 then perform private.raise_error('validation:no_change'); end if;
  v_dq := v_q1 - v_q0;

  select coalesce(b.on_hand, 0), coalesce(b.reserved, 0) into v_remaining, v_reserved
  from public.stock_balances b where b.lot_id = v_rl.lot_id and b.condition = 'sellable';
  v_remaining := coalesce(v_remaining, 0);
  v_reserved := coalesce(v_reserved, 0);
  -- Only stock still in the lot (and not reserved for orders) can be taken back.
  if v_remaining + v_dq < v_reserved then
    perform private.raise_error('validation:correction_exceeds_remaining', jsonb_build_object(
      'lot_remaining', v_remaining::text, 'reserved', v_reserved::text, 'change', v_dq::text,
      'rule', 'use a stock count for stock that has already left this lot'));
  end if;
  v_used := greatest(least(v_q0 - v_remaining, v_q0), 0);

  -- Ledger: re-enter what remains at the corrected cost, then take out the remainder at the old cost.
  if v_remaining + v_dq > 0 then
    perform private.post_movement(v_rc.location_id, v_rl.item_id, v_rl.lot_id, 'sellable', v_remaining + v_dq, v_c1,
      'receipt', v_reason.code, 'receipt_correction', v_correction, v_rl.receipt_line_id, p_request_key, v_actor, v_actor);
  end if;
  if v_remaining > 0 then
    perform private.post_movement(v_rc.location_id, v_rl.item_id, v_rl.lot_id, 'sellable', -v_remaining, v_c0,
      'reversal', v_reason.code, 'receipt_correction', v_correction, v_rl.receipt_line_id, p_request_key, v_actor, v_actor);
  end if;

  -- Weighted average: the same value change applied to the location's valued stock.
  v_value_change := (v_remaining + v_dq) * v_c1 - v_remaining * v_c0;
  select * into v_val from public.item_valuation v
   where v.location_id = v_rc.location_id and v.item_id = v_rl.item_id for update;
  v_new_qty := coalesce(v_val.valued_qty, 0) + v_dq;
  v_new_value := coalesce(v_val.valued_qty, 0) * coalesce(v_val.avg_unit_cost, 0) + v_value_change;
  if v_new_qty < 0 or v_new_value < -0.005 then
    perform private.raise_error('validation:correction_exceeds_remaining', jsonb_build_object(
      'rule', 'the location has less valued stock than this correction removes; use a stock count'));
  end if;
  insert into public.item_valuation (location_id, item_id, valued_qty, avg_unit_cost)
  values (v_rc.location_id, v_rl.item_id, v_new_qty, case when v_new_qty > 0 then round(greatest(v_new_value, 0) / v_new_qty, 8) else v_c1 end)
  on conflict (location_id, item_id) do update
    set valued_qty = excluded.valued_qty, avg_unit_cost = excluded.avg_unit_cost, updated_at = now();

  -- Purchase order progress follows the corrected packs.
  if v_rl.po_line_id is not null and v_dq <> 0 then
    update public.purchase_order_lines
       set received_packs = greatest(received_packs + round(v_dq / v_pack, 6), 0)
     where po_line_id = v_rl.po_line_id;
    select * into v_po from public.purchase_orders p where p.po_id = v_rc.po_id for update;
    if v_po.status in ('partially_received', 'received') then
      v_open_left := exists (select 1 from public.purchase_order_lines l
                              where l.po_id = v_po.po_id and l.received_packs + l.cancelled_packs < l.ordered_packs);
      update public.purchase_orders
         set status = case when v_open_left then 'partially_received' else 'received' end,
             closed_at = case when v_open_left then null else coalesce(closed_at, now()) end,
             version = version + 1
       where po_id = v_po.po_id;
    end if;
  end if;

  insert into public.receipt_corrections (correction_id, receipt_line_id, receipt_id, location_id, item_id, lot_id,
    from_base_quantity, to_base_quantity, from_unit_cost, to_unit_cost, lot_remaining_before,
    inventory_value_change_cents, already_issued_qty, already_issued_cost_difference_cents,
    reason_code, note, corrected_by, request_key)
  values (v_correction, v_rl.receipt_line_id, v_rc.receipt_id, v_rc.location_id, v_rl.item_id, v_rl.lot_id,
    v_q0, v_q1, v_c0, v_c1, v_remaining, round(v_value_change * 100)::bigint, v_used,
    round(v_used * (v_c1 - v_c0) * 100)::bigint, v_reason.code, btrim(p_note), v_actor, p_request_key);

  perform private.write_audit(v_actor, 'receipt.correct_line', 'receipt_line', v_rl.receipt_line_id::text, v_rc.location_id,
    p_request_key, jsonb_build_object('base_quantity', v_q0, 'unit_cost', v_c0),
    jsonb_build_object('base_quantity', v_q1, 'unit_cost', v_c1, 'receipt_number', v_rc.receipt_number,
      'item_id', v_rl.item_id, 'inventory_value_change_cents', round(v_value_change * 100)::bigint,
      'already_issued_qty', v_used), btrim(p_note), v_actor);
  v_result := jsonb_build_object('ok', true, 'correction_id', v_correction, 'receipt_number', v_rc.receipt_number,
    'item_id', v_rl.item_id, 'from_base_quantity', v_q0::text, 'to_base_quantity', v_q1::text,
    'from_unit_cost', v_c0::text, 'to_unit_cost', v_c1::text,
    'inventory_value_change_cents', round(v_value_change * 100)::bigint,
    'already_issued_qty', v_used::text, 'already_issued_cost_difference_cents', round(v_used * (v_c1 - v_c0) * 100)::bigint);
  return private.idem_finish(v_actor, p_request_key, v_result);
end;
$$;
revoke all on function public.correct_receipt_line(uuid, uuid, numeric, bigint, text, text) from public, anon;
grant execute on function public.correct_receipt_line(uuid, uuid, numeric, bigint, text, text) to authenticated;

-- A purchase order's receipt lines with their current figures and correction history (managers).
create function public.get_po_receipt_lines(p_po_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_po public.purchase_orders;
begin
  select * into v_po from public.purchase_orders p where p.po_id = p_po_id;
  if v_po.po_id is null then perform private.raise_error('validation:unknown_purchase_order'); end if;
  perform private.require_location_role(v_po.location_id, array['manager']);
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'receipt_line_id', l.receipt_line_id, 'receipt_number', r.receipt_number, 'business_date', r.business_date,
             'line_no', l.line_no, 'item_id', l.item_id, 'item_name', i.name, 'base_unit', i.base_unit,
             'pack_base_qty', l.pack_base_qty_snapshot::text,
             'received_base_quantity', l.base_quantity::text, 'received_unit_cost', l.unit_cost::text,
             'base_quantity', e.base_quantity::text, 'unit_cost', e.unit_cost::text,
             'lot_remaining', coalesce(b.on_hand, 0)::text, 'lot_reserved', coalesce(b.reserved, 0)::text,
             'corrections', coalesce((
               select jsonb_agg(jsonb_build_object('corrected_at', c.corrected_at, 'corrected_by', emp.display_name,
                        'from_base_quantity', c.from_base_quantity::text, 'to_base_quantity', c.to_base_quantity::text,
                        'from_unit_cost', c.from_unit_cost::text, 'to_unit_cost', c.to_unit_cost::text,
                        'already_issued_cost_difference_cents', c.already_issued_cost_difference_cents,
                        'reason_code', c.reason_code, 'note', c.note) order by c.corrected_at)
               from public.receipt_corrections c join public.employees emp on emp.employee_id = c.corrected_by
               where c.receipt_line_id = l.receipt_line_id), '[]'::jsonb))
           order by r.received_at, l.line_no)
    from public.receipts r
    join public.receipt_lines l on l.receipt_id = r.receipt_id
    join public.items i on i.item_id = l.item_id
    cross join lateral private.receipt_line_effective(l.receipt_line_id) e
    left join public.stock_balances b on b.lot_id = l.lot_id and b.condition = 'sellable'
    where r.po_id = p_po_id), '[]'::jsonb);
end;
$$;
revoke all on function public.get_po_receipt_lines(uuid) from public, anon;
grant execute on function public.get_po_receipt_lines(uuid) to authenticated;

-- Invoice matching uses the corrected receipt figures.
create or replace function private.write_invoice_lines(p_invoice public.supplier_invoices, p_revision integer, p_lines jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r record;
  v_no integer := 0;
  v_rl public.receipt_lines;
  v_rc public.receipts;
  v_eff_qty numeric;
  v_eff_cost numeric;
  v_line_cents bigint;
  v_prior numeric;
  v_qty_var numeric;
  v_price_var bigint;
  v_disc text;
  v_total bigint := 0;
  v_any boolean := false;
begin
  if p_lines is null or jsonb_typeof(p_lines) <> 'array' or jsonb_array_length(p_lines) = 0 or jsonb_array_length(p_lines) > 200 then
    perform private.raise_error('validation:lines');
  end if;
  for r in select * from jsonb_to_recordset(p_lines) as x(receipt_line_id uuid, item_id text, description text,
                                                           quantity numeric, unit_price numeric, line_cents bigint) loop
    v_no := v_no + 1;
    if r.quantity is null or r.quantity <= 0 or r.quantity <> round(r.quantity, 6) then
      perform private.raise_error('validation:quantity', jsonb_build_object('line_no', v_no));
    end if;
    if r.unit_price is null or r.unit_price < 0 or r.unit_price <> round(r.unit_price, 8) then
      perform private.raise_error('validation:unit_price', jsonb_build_object('line_no', v_no));
    end if;
    v_line_cents := coalesce(r.line_cents, round(r.quantity * r.unit_price * 100)::bigint);
    if v_line_cents < 0 then perform private.raise_error('validation:line_cents', jsonb_build_object('line_no', v_no)); end if;
    v_rl := null; v_rc := null; v_qty_var := null; v_price_var := null; v_disc := null; v_eff_qty := null; v_eff_cost := null;
    if r.receipt_line_id is not null then
      select * into v_rl from public.receipt_lines l where l.receipt_line_id = r.receipt_line_id;
      select * into v_rc from public.receipts c where c.receipt_id = v_rl.receipt_id;
      if v_rl.receipt_line_id is null or v_rc.supplier_id <> p_invoice.supplier_id or v_rc.location_id <> p_invoice.location_id then
        perform private.raise_error('validation:receipt_line_mismatch', jsonb_build_object('line_no', v_no,
          'rule', 'receipt line must be from the same supplier and location'));
      end if;
      if r.item_id is not null and r.item_id <> v_rl.item_id then
        perform private.raise_error('validation:receipt_line_item', jsonb_build_object('line_no', v_no));
      end if;
      select e.base_quantity, e.unit_cost into v_eff_qty, v_eff_cost from private.receipt_line_effective(v_rl.receipt_line_id) e;
      select coalesce(sum(il.quantity), 0) into v_prior
      from public.supplier_invoice_lines il join public.supplier_invoices i on i.invoice_id = il.invoice_id
      where il.receipt_line_id = v_rl.receipt_line_id and il.revision = i.revision and i.status <> 'void'
        and i.invoice_id <> p_invoice.invoice_id;
      v_qty_var := v_prior + r.quantity - v_eff_qty;
      v_price_var := v_line_cents - round(r.quantity * v_eff_cost * 100)::bigint;
      v_disc := case when v_qty_var <> 0 and v_price_var <> 0 then 'quantity_and_price'
                     when v_qty_var <> 0 then 'quantity'
                     when v_price_var <> 0 then 'price' end;
    elsif r.item_id is not null then
      v_disc := 'unmatched';
    end if;
    v_any := v_any or v_disc is not null;
    insert into public.supplier_invoice_lines (invoice_id, revision, line_no, receipt_line_id, item_id, description, quantity,
      unit_price, line_cents, received_qty, receipt_unit_cost, qty_variance, price_variance_cents, discrepancy)
    values (p_invoice.invoice_id, p_revision, v_no, r.receipt_line_id, coalesce(r.item_id, v_rl.item_id),
      nullif(btrim(r.description), ''), r.quantity, r.unit_price, v_line_cents, v_eff_qty, v_eff_cost,
      v_qty_var, v_price_var, v_disc);
    v_total := v_total + v_line_cents;
  end loop;
  return jsonb_build_object('lines_cents', v_total, 'has_discrepancy', v_any);
end;
$$;

create or replace function public.get_matchable_receipt_lines(p_location_id text, p_supplier_id text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.require_location_role(p_location_id, array['manager']);
  return coalesce((
    select jsonb_agg(jsonb_build_object('receipt_line_id', l.receipt_line_id, 'receipt_number', r.receipt_number,
      'business_date', r.business_date, 'item_id', l.item_id, 'item_name', i.name, 'base_unit', i.base_unit,
      'base_quantity', e.base_quantity::text, 'unit_cost', e.unit_cost::text,
      'corrected', exists (select 1 from public.receipt_corrections c where c.receipt_line_id = l.receipt_line_id),
      'invoiced_quantity', (select coalesce(sum(il.quantity), 0)::text from public.supplier_invoice_lines il
                            join public.supplier_invoices v on v.invoice_id = il.invoice_id
                            where il.receipt_line_id = l.receipt_line_id and il.revision = v.revision and v.status <> 'void'))
      order by r.received_at desc, l.line_no)
    from public.receipt_lines l
    join public.receipts r on r.receipt_id = l.receipt_id
    join public.items i on i.item_id = l.item_id
    cross join lateral private.receipt_line_effective(l.receipt_line_id) e
    where r.location_id = p_location_id and r.supplier_id = p_supplier_id
      and r.received_at > now() - interval '180 days'), '[]'::jsonb);
end;
$$;

-- ---------------------------------------------------------------------------
-- 3. Reserve only lots still good on the pickup day; early expiry warnings
-- ---------------------------------------------------------------------------
-- Available stock in lots still good on p_date (today's rule when p_date is today).
create function private.available_qty_until(p_location_id text, p_item_id text, p_date date)
returns numeric
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(sum(b.on_hand - b.reserved), 0)
  from public.stock_balances b
  join public.lots l on l.lot_id = b.lot_id
  where b.location_id = p_location_id and b.item_id = p_item_id and b.condition = 'sellable'
    and private.lot_is_eligible(l.use_by_date)
    and (l.use_by_date is null or l.use_by_date >= p_date);
$$;
revoke all on function private.available_qty_until(text, text, date) from public, anon, authenticated;

create function private.reserve_fefo_until(p_order_id uuid, p_location_id text, p_item_id text, p_qty numeric,
  p_purpose text, p_good_until date)
returns numeric
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_remaining numeric := p_qty;
  v_take numeric;
  r record;
begin
  for r in
    select b.lot_id, b.on_hand - b.reserved as free
    from public.stock_balances b
    join public.lots l on l.lot_id = b.lot_id
    where b.location_id = p_location_id and b.item_id = p_item_id and b.condition = 'sellable'
      and private.lot_is_eligible(l.use_by_date)
      and (l.use_by_date is null or l.use_by_date >= p_good_until)
      and b.on_hand - b.reserved > 0
    order by l.use_by_date nulls last, l.received_at, l.lot_id
  loop
    exit when v_remaining <= 0;
    v_take := least(r.free, v_remaining);
    update public.stock_balances set reserved = reserved + v_take, updated_at = now()
     where lot_id = r.lot_id and condition = 'sellable';
    insert into public.reservation_allocations (order_id, location_id, item_id, lot_id, quantity, purpose)
    values (p_order_id, p_location_id, p_item_id, r.lot_id, v_take, p_purpose);
    v_remaining := v_remaining - v_take;
  end loop;
  return greatest(v_remaining, 0);
end;
$$;
revoke all on function private.reserve_fefo_until(uuid, text, text, numeric, text, date) from public, anon, authenticated;

create or replace function private.reserve_fefo(p_order_id uuid, p_location_id text, p_item_id text, p_qty numeric, p_purpose text)
returns numeric
language sql
security definer
set search_path = ''
as $$
  select private.reserve_fefo_until(p_order_id, p_location_id, p_item_id, p_qty, p_purpose, private.business_date());
$$;

-- The day an order is due: its requested pickup day (website), else today.
create function private.order_due_date(p_order_id uuid)
returns date
language sql
stable
security definer
set search_path = ''
as $$
  select greatest(coalesce(private.business_date(o.requested_pickup_at), private.business_date()), private.business_date())
  from public.orders o where o.order_id = p_order_id;
$$;
revoke all on function private.order_due_date(uuid) from public, anon, authenticated;

create or replace function private.reserve_order(p_order_id uuid, p_location_id text, p_revision integer)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_needs jsonb;
  v_items text[];
  v_short jsonb;
  r record;
  v_left numeric;
  v_due date := coalesce(private.order_due_date(p_order_id), private.business_date());
begin
  select coalesce(jsonb_agg(jsonb_build_object('item_id', n.item_id, 'purpose', n.purpose, 'qty', n.qty)
                            order by n.item_id, n.purpose), '[]'::jsonb)
    into v_needs
  from (
    select x.item_id, x.purpose, sum(x.qty) as qty from (
      select q.component_item_id as item_id, 'kitchen' as purpose, q.required_qty as qty
      from public.order_line_requirements q
      join public.order_lines l on l.order_line_id = q.order_line_id
      where l.order_id = p_order_id and l.revision = p_revision
      union all
      select l.item_id, 'retail', l.quantity::numeric
      from public.order_lines l
      where l.order_id = p_order_id and l.revision = p_revision and l.item_type = 'retail'
    ) x group by x.item_id, x.purpose
  ) n;

  select array_agg(distinct e ->> 'item_id' order by e ->> 'item_id') into v_items from jsonb_array_elements(v_needs) e;
  perform private.lock_stock(p_location_id, v_items);

  -- Check every item before writing any allocation (no partial reservations). For a later
  -- pickup only lots still good on that day count (ADR 0055).
  select jsonb_agg(jsonb_build_object('item_id', s.item_id, 'name', i.name, 'base_unit', i.base_unit,
           'required', s.need::text, 'available', s.avail::text, 'shortfall', (s.need - s.avail)::text) order by s.item_id)
    into v_short
  from (select e ->> 'item_id' as item_id, sum((e ->> 'qty')::numeric) as need,
               private.available_qty_until(p_location_id, e ->> 'item_id', v_due) as avail
        from jsonb_array_elements(v_needs) e group by e ->> 'item_id') s
  join public.items i on i.item_id = s.item_id
  where s.avail < s.need;
  if v_short is not null then
    perform private.raise_error('insufficient_stock', jsonb_build_object('location_id', p_location_id, 'shortages', v_short,
      'good_until', case when v_due > private.business_date() then v_due end));
  end if;

  for r in select x.item_id, x.purpose, x.qty from jsonb_to_recordset(v_needs) as x(item_id text, purpose text, qty numeric) loop
    v_left := private.reserve_fefo_until(p_order_id, p_location_id, r.item_id, r.qty, r.purpose, v_due);
    if v_left > 0 then
      perform private.raise_error('insufficient_stock', jsonb_build_object('item_id', r.item_id, 'shortfall', v_left::text));
    end if;
  end loop;
end;
$$;

-- Accepted orders whose reserved lots expire before the order is due, or by tomorrow (kitchen staff).
create function public.get_expiry_warnings(p_location_id text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_today date;
begin
  perform private.require_actor();
  perform private.require_location_role(p_location_id, array['employee', 'manager']);
  v_today := private.business_date();
  return jsonb_build_object(
    'today', v_today,
    'rule', 'an accepted order holds stock from a lot whose use-by date is before the order is due, or is today or tomorrow',
    'orders', coalesce((
      select jsonb_agg(jsonb_build_object('order_id', o.order_id, 'pickup_code', o.pickup_code,
               'due_date', private.order_due_date(o.order_id), 'items', o.items) order by o.earliest, o.pickup_code)
      from (
        select x.order_id, x.pickup_code, min(x.use_by_date) as earliest,
               jsonb_agg(jsonb_build_object('item_id', x.item_id, 'name', x.name, 'use_by_date', x.use_by_date,
                         'quantity', x.qty::text, 'base_unit', x.base_unit) order by x.use_by_date, x.item_id) as items
        from (
          select o.order_id, o.pickup_code, a.item_id, i.name, i.base_unit, l.use_by_date, sum(a.quantity) as qty
          from public.orders o
          join public.reservation_allocations a on a.order_id = o.order_id and a.status = 'active'
          join public.lots l on l.lot_id = a.lot_id
          join public.items i on i.item_id = a.item_id
          where o.location_id = p_location_id and o.status = 'accepted' and l.use_by_date is not null
            and (l.use_by_date < private.order_due_date(o.order_id) or l.use_by_date <= v_today + 1)
          group by o.order_id, o.pickup_code, a.item_id, i.name, i.base_unit, l.use_by_date
        ) x group by x.order_id, x.pickup_code
      ) o), '[]'::jsonb));
end;
$$;
revoke all on function public.get_expiry_warnings(text) from public, anon;
grant execute on function public.get_expiry_warnings(text) to authenticated;

-- The demo reset empties the corrections with the receipts they belong to.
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
    public.receipt_corrections,
    public.historical_inventory_daily,
    public.inventory_reviews,
    public.historical_purchase_order_lines,
    public.historical_purchase_orders,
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
  select 34;
$$;
