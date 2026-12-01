-- 0032 Supplier scorecard, demo purchase-order history, adding suppliers,
-- "Closed" purchase orders and periodic inventory review (rubric #7).
--
-- 1. Demo PO history. Like the demo sales history (0005), six months of
--    synthetic purchase orders live in their own historical_* tables: they never
--    post stock, cost or payables, so today's inventory and the operational
--    tables are untouched. private.seed_demo_po_history() builds them
--    deterministically (no random values) from the suppliers, their items and
--    the sales-history date range (orders continue four weeks past it), so a
--    demo reset reproduces the same rows.
--    Each supplier gets a delivery profile (most reliable, some fair, some poor)
--    so the scorecard has something to separate.
-- 2. get_supplier_scorecard(): per supplier, computed from PO history (demo
--    history + real purchase orders): on-time delivery rate, average actual vs
--    quoted lead time, fill rate, amounts owed and due dates, and an overall
--    score (40% on-time + 40% fill rate + 20% lead-time accuracy) with a
--    Keep (90+) / Watch (75-89) / Replace (<75) rating. Payment tracking is
--    shown but not scored: it measures us, not the supplier.
-- 3. create_supplier / add_supplier_item (owner): add a new supplier with
--    contact info and payment terms, and the items it sells with pack, cost and
--    quoted lead time.
-- 4. get_closed_purchase_orders(): a received PO is "Closed" once every received
--    line is on a supplier invoice that is paid.
-- 5. Periodic review: managers record a stock review per location
--    (record_inventory_review); get_inventory_review_status shows the last
--    reviews and when the next one is due (every 7 days).

-- ---------------------------------------------------------------------------
-- Deterministic pseudo-random number 0..2^31-1 from a text key (stable across
-- runs and Postgres versions).
-- ---------------------------------------------------------------------------
create function private.demo_hash(p_key text)
returns integer
language sql
immutable
set search_path = ''
as $$
  select (('x' || substr(md5(p_key), 1, 8))::bit(32)::bigint & 2147483647)::integer;
$$;
revoke all on function private.demo_hash(text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 1. Demo purchase-order history (synthetic; demo databases only)
-- ---------------------------------------------------------------------------
create table public.historical_purchase_orders (
  po_number text primary key,
  dataset_id text not null,
  location_id text not null references public.locations (location_id) on delete restrict,
  supplier_id text not null references public.suppliers (supplier_id) on delete restrict,
  order_date date not null,
  quoted_lead_days integer not null check (quoted_lead_days >= 0),
  expected_date date not null,
  received_date date not null,
  terms_days integer not null check (terms_days >= 0),
  amount_cents bigint not null check (amount_cents >= 0),
  due_date date not null,
  paid_date date,
  provenance text not null default 'synthetic_demo_history',
  constraint historical_purchase_orders_dates check (expected_date >= order_date and received_date >= order_date)
);
create index historical_purchase_orders_supplier on public.historical_purchase_orders (supplier_id);
create index historical_purchase_orders_location on public.historical_purchase_orders (location_id);

create table public.historical_purchase_order_lines (
  po_number text not null references public.historical_purchase_orders (po_number) on delete restrict,
  line_no integer not null check (line_no > 0),
  dataset_id text not null,
  item_id text not null references public.items (item_id) on delete restrict,
  ordered_base_qty numeric(18, 6) not null check (ordered_base_qty > 0),
  received_base_qty numeric(18, 6) not null check (received_base_qty >= 0),
  line_cents bigint not null check (line_cents >= 0),
  primary key (po_number, line_no)
);
create index historical_purchase_order_lines_item on public.historical_purchase_order_lines (item_id);

create trigger historical_purchase_orders_insert_guard
  before insert on public.historical_purchase_orders
  for each row execute function private.historical_insert_guard();
create trigger historical_purchase_order_lines_insert_guard
  before insert on public.historical_purchase_order_lines
  for each row execute function private.historical_insert_guard();
create trigger historical_purchase_orders_immutable
  before update or delete on public.historical_purchase_orders
  for each row execute function private.forbid_update_delete();
create trigger historical_purchase_order_lines_immutable
  before update or delete on public.historical_purchase_order_lines
  for each row execute function private.forbid_update_delete();
create trigger historical_purchase_orders_no_truncate
  before truncate on public.historical_purchase_orders
  for each statement execute function private.forbid_truncate_outside_demo();
create trigger historical_purchase_order_lines_no_truncate
  before truncate on public.historical_purchase_order_lines
  for each statement execute function private.forbid_truncate_outside_demo();

alter table public.historical_purchase_orders enable row level security;
alter table public.historical_purchase_order_lines enable row level security;
revoke all on table public.historical_purchase_orders, public.historical_purchase_order_lines from anon, authenticated;
grant select on table public.historical_purchase_orders, public.historical_purchase_order_lines to authenticated;
create policy historical_purchase_orders_read on public.historical_purchase_orders for select to authenticated
  using (location_id in (select private.managed_location_ids()));
create policy historical_purchase_order_lines_read on public.historical_purchase_order_lines for select to authenticated
  using (exists (select 1 from public.historical_purchase_orders h where h.po_number = historical_purchase_order_lines.po_number
                 and h.location_id in (select private.managed_location_ids())));

-- Demo PO plan: one row per purchase order (weekly per supplier and location
-- over the sales-history range and four weeks past it). Every value comes from
-- a hash of the PO number, so the rows are identical after every reset.
-- Delivery profile: every 5th supplier (by id) is poor, every 5th from the
-- third is fair, the rest are good.
create function private.demo_po_headers(p_from date, p_to date)
returns table (po_number text, location_id text, supplier_id text, order_date date, quoted_lead_days integer,
               terms_days integer, profile text, h integer, expected_date date, received_date date)
language sql
stable
set search_path = ''
as $$
  with sup as (
    select s.supplier_id, coalesce(s.payment_terms_days, 30) as terms,
           row_number() over (order by s.supplier_id) as rn,
           coalesce(max(si.procurement_lead_days), 3) as quoted
    from public.suppliers s
    join public.supplier_items si on si.supplier_id = s.supplier_id and si.archived_at is null
         and si.pack_base_qty is not null and si.pack_cost_cents is not null
    where s.archived_at is null
    group by s.supplier_id, s.payment_terms_days
  ), prof as (
    select sup.*, case (sup.rn - 1) % 5 when 4 then 'poor' when 2 then 'fair' else 'good' end as profile
    from sup
  ), wk as (
    select gs::date as week_start from generate_series(p_from, p_to + 21, interval '7 days') gs
  ), base as (
    select p.supplier_id, p.terms, p.quoted::integer as quoted, p.profile, l.location_id,
           'HPO-' || l.short_code || '-' || p.supplier_id || '-' || to_char(w.week_start, 'YYYYMMDD') as po_number,
           w.week_start + (private.demo_hash(p.supplier_id || l.location_id) % 5) as order_date
    from prof p cross join public.locations l cross join wk w
  ), timed as (
    select b.*, private.demo_hash(b.po_number) % 100 as h,
           case b.profile
             when 'good' then case when private.demo_hash(b.po_number) % 100 < 5 then 1
                                   when private.demo_hash(b.po_number) % 100 >= 95 then -1 else 0 end
             when 'fair' then case when private.demo_hash(b.po_number) % 100 < 30 then 1 + private.demo_hash(b.po_number) % 2
                                   when private.demo_hash(b.po_number) % 100 >= 96 then -1 else 0 end
             else case when private.demo_hash(b.po_number) % 100 < 55 then 1 + private.demo_hash(b.po_number) % 4 else 0 end
           end as delay_days
    from base b
  )
  select t.po_number, t.location_id, t.supplier_id, t.order_date, t.quoted, t.terms, t.profile, t.h,
         t.order_date + t.quoted,
         greatest(t.order_date + 1, t.order_date + t.quoted + t.delay_days)
  from timed t
  -- Orders run four weeks past the sales history so recent invoices are still open (owed) at demo time.
  where greatest(t.order_date + 1, t.order_date + t.quoted + t.delay_days) <= p_to + 28;
$$;
revoke all on function private.demo_po_headers(date, date) from public, anon, authenticated;

-- Demo PO lines: every item the supplier sells with a pack, 2-6 packs each;
-- some deliveries are short (more often for fair and poor suppliers).
create function private.demo_po_lines(p_from date, p_to date)
returns table (po_number text, line_no integer, item_id text, ordered_base_qty numeric, received_base_qty numeric,
               line_cents bigint)
language sql
stable
set search_path = ''
as $$
  with l as (
    select o.po_number, o.profile,
           row_number() over (partition by o.po_number order by si.item_id)::integer as line_no,
           si.item_id, si.pack_base_qty, si.pack_cost_cents,
           (2 + private.demo_hash(o.po_number || si.item_id) % 5) * si.pack_base_qty as ordered_base_qty,
           private.demo_hash(o.po_number || si.item_id || 'fill') % 100 as hf
    from private.demo_po_headers(p_from, p_to) o
    join public.supplier_items si on si.supplier_id = o.supplier_id and si.archived_at is null
         and si.pack_base_qty is not null and si.pack_cost_cents is not null
  ), r as (
    select l.*, round(l.ordered_base_qty * case
             when l.profile = 'good' and l.hf < 3 then 0.90
             when l.profile = 'fair' and l.hf < 15 then 0.85
             when l.profile = 'poor' and l.hf < 45 then 0.70
             else 1 end, 6) as received_base_qty
    from l
  )
  select r.po_number, r.line_no, r.item_id, r.ordered_base_qty, r.received_base_qty,
         round(r.received_base_qty / r.pack_base_qty * r.pack_cost_cents)::bigint
  from r;
$$;
revoke all on function private.demo_po_lines(date, date) from public, anon, authenticated;

-- Builds the demo PO history once (no-op outside demo, without sales history,
-- or when it already exists). Invoices due within 30 days after the sales
-- history ends are paid (on or a few days before the due date); later ones are
-- still owed.
create function private.seed_demo_po_history()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_mode text;
  v_dataset text;
  v_from date;
  v_to date;
begin
  select s.data_mode, s.dataset_id into v_mode, v_dataset from public.app_settings s where s.singleton;
  if v_mode is distinct from 'demo' then return 0; end if;
  if exists (select 1 from public.historical_purchase_orders) then return 0; end if;
  select min(h.business_date), max(h.business_date) into v_from, v_to from public.historical_sales_orders h;
  if v_from is null then return 0; end if;

  insert into public.historical_purchase_orders (po_number, dataset_id, location_id, supplier_id, order_date,
    quoted_lead_days, expected_date, received_date, terms_days, amount_cents, due_date, paid_date)
  select o.po_number, v_dataset, o.location_id, o.supplier_id, o.order_date, o.quoted_lead_days, o.expected_date,
         o.received_date, o.terms_days, a.amount, o.received_date + o.terms_days,
         case when o.received_date + o.terms_days <= v_to + 30
              then greatest(o.received_date, o.received_date + o.terms_days - (o.h % 4)) end
  from private.demo_po_headers(v_from, v_to) o
  join (select l.po_number, sum(l.line_cents)::bigint as amount
        from private.demo_po_lines(v_from, v_to) l group by l.po_number) a on a.po_number = o.po_number;

  insert into public.historical_purchase_order_lines (po_number, line_no, dataset_id, item_id, ordered_base_qty,
    received_base_qty, line_cents)
  select l.po_number, l.line_no, v_dataset, l.item_id, l.ordered_base_qty, l.received_base_qty, l.line_cents
  from private.demo_po_lines(v_from, v_to) l;

  return (select count(*)::integer from public.historical_purchase_orders);
end;
$$;
revoke all on function private.seed_demo_po_history() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. Supplier scorecard
-- ---------------------------------------------------------------------------
create function public.get_supplier_scorecard()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_tz text;
  v_today date;
  v_result jsonb;
begin
  perform private.require_actor();
  if not private.is_owner_or_manager() then
    perform private.raise_error('unauthorized', jsonb_build_object('required_role', 'manager'));
  end if;
  v_tz := (select s.business_timezone from public.app_settings s where s.singleton);
  v_today := private.business_date();

  with locs as (select private.managed_location_ids() as location_id),
  -- One row per finished PO (everything received, or the rest closed): when it was ordered,
  -- the quoted lead time, the expected date and when it actually arrived.
  po_hist as (
    select h.supplier_id, h.order_date, h.quoted_lead_days as quoted, h.expected_date, h.received_date,
           (select sum(l.ordered_base_qty) from public.historical_purchase_order_lines l where l.po_number = h.po_number) as ordered,
           (select sum(l.received_base_qty) from public.historical_purchase_order_lines l where l.po_number = h.po_number) as received
    from public.historical_purchase_orders h
    where h.location_id in (select location_id from locs)
  ), po_live as (
    select p.supplier_id,
           (p.submitted_at at time zone v_tz)::date as order_date,
           coalesce((select max(si.procurement_lead_days) from public.purchase_order_lines pl
                     join public.supplier_items si on si.supplier_item_id = pl.supplier_item_id
                     where pl.po_id = p.po_id),
                    p.expected_date - (p.submitted_at at time zone v_tz)::date) as quoted,
           p.expected_date,
           (select max(r.business_date) from public.receipts r where r.po_id = p.po_id) as received_date,
           (select sum(pl.ordered_packs * pl.pack_base_qty) from public.purchase_order_lines pl where pl.po_id = p.po_id) as ordered,
           (select sum(pl.received_packs * pl.pack_base_qty) from public.purchase_order_lines pl where pl.po_id = p.po_id) as received
    from public.purchase_orders p
    where p.location_id in (select location_id from locs)
      and p.status = 'received' and p.submitted_at is not null and p.expected_date is not null
      and exists (select 1 from public.receipts r where r.po_id = p.po_id)
  ), po_all as (
    select * from po_hist union all select * from po_live
  ), perf as (
    select a.supplier_id,
           count(*) as pos,
           100.0 * count(*) filter (where a.received_date <= a.expected_date) / count(*) as on_time_pct,
           avg(a.received_date - a.order_date) as avg_actual_lead,
           avg(a.quoted) as avg_quoted_lead,
           avg(greatest(a.received_date - a.expected_date, 0)) as avg_days_late,
           100.0 * sum(a.received) / nullif(sum(a.ordered), 0) as fill_pct,
           max(a.received_date) as last_received
    from po_all a group by a.supplier_id
  ),
  -- Money we owe: open demo-history invoices plus open real supplier invoices.
  owed_hist as (
    select h.supplier_id, h.amount_cents as owed_cents, h.due_date
    from public.historical_purchase_orders h
    where h.location_id in (select location_id from locs) and h.paid_date is null
  ), owed_live as (
    select i.supplier_id, i.total_cents - a.applied as owed_cents, i.due_date
    from public.supplier_invoices i
    cross join lateral (select (private.invoice_applied_cents(i.invoice_id) ->> 'paid')::bigint
                               + (private.invoice_applied_cents(i.invoice_id) ->> 'credited')::bigint as applied) a
    where i.location_id in (select location_id from locs) and i.status in ('open', 'partially_paid')
  ), owed as (
    select o.supplier_id, sum(o.owed_cents) as owed_cents,
           sum(o.owed_cents) filter (where o.due_date < v_today) as overdue_cents,
           count(*) as open_invoices,
           min(o.due_date) filter (where o.due_date >= v_today) as next_due_date,
           min(o.due_date) as oldest_due_date
    from (select * from owed_hist union all select * from owed_live) o
    where o.owed_cents > 0
    group by o.supplier_id
  ), scored as (
    select s.supplier_id, s.name, s.payment_terms_days, s.phone, s.contact_email,
           p.pos, p.on_time_pct, p.avg_actual_lead, p.avg_quoted_lead, p.avg_days_late, p.fill_pct, p.last_received,
           greatest(0, 100 - 10 * coalesce(p.avg_days_late, 0)) as lead_accuracy,
           o.owed_cents, o.overdue_cents, o.open_invoices, o.next_due_date, o.oldest_due_date
    from public.suppliers s
    left join perf p on p.supplier_id = s.supplier_id
    left join owed o on o.supplier_id = s.supplier_id
    where s.archived_at is null
  )
  select jsonb_build_object(
    'as_of', v_today,
    'rule', jsonb_build_object(
      'score', '40% on-time delivery + 40% fill rate + 20% lead-time accuracy',
      'lead_time_accuracy', '100 minus 10 points per day late on average (never below 0)',
      'on_time', 'received on or before the expected date (order date + quoted lead time)',
      'keep', 90, 'watch', 75, 'minimum_orders', 3,
      'payment', 'shown for tracking; not part of the score (it measures us, not the supplier)'),
    'sources', 'demo purchase-order history (synthetic) + purchase orders received in the app',
    'suppliers', coalesce(jsonb_agg(jsonb_build_object(
      'supplier_id', x.supplier_id, 'name', x.name, 'payment_terms_days', x.payment_terms_days,
      'phone', x.phone, 'contact_email', x.contact_email,
      'orders', coalesce(x.pos, 0),
      'on_time_pct', round(x.on_time_pct, 1),
      'avg_actual_lead_days', round(x.avg_actual_lead, 1),
      'avg_quoted_lead_days', round(x.avg_quoted_lead, 1),
      'fill_rate_pct', round(x.fill_pct, 1),
      'lead_accuracy_pct', case when x.pos is not null then round(x.lead_accuracy, 1) end,
      'last_received', x.last_received,
      'owed_cents', coalesce(x.owed_cents, 0),
      'overdue_cents', coalesce(x.overdue_cents, 0),
      'open_invoices', coalesce(x.open_invoices, 0),
      'next_due_date', x.next_due_date,
      'oldest_due_date', x.oldest_due_date,
      'score', case when coalesce(x.pos, 0) >= 3
                    then round(0.4 * x.on_time_pct + 0.4 * coalesce(x.fill_pct, 0) + 0.2 * x.lead_accuracy, 1) end,
      'rating', case when coalesce(x.pos, 0) < 3 then 'not_enough_history'
                     when 0.4 * x.on_time_pct + 0.4 * coalesce(x.fill_pct, 0) + 0.2 * x.lead_accuracy >= 90 then 'keep'
                     when 0.4 * x.on_time_pct + 0.4 * coalesce(x.fill_pct, 0) + 0.2 * x.lead_accuracy >= 75 then 'watch'
                     else 'replace' end)
      order by x.supplier_id), '[]'::jsonb))
  into v_result
  from scored x;
  return v_result;
end;
$$;
revoke all on function public.get_supplier_scorecard() from public, anon;
grant execute on function public.get_supplier_scorecard() to authenticated;

-- ---------------------------------------------------------------------------
-- 3. Owner: add a supplier, and the items it sells
-- ---------------------------------------------------------------------------
create function public.create_supplier(p_request_key uuid, p_name text, p_phone text default null,
  p_contact_email text default null, p_address text default null, p_payment_terms_days integer default null,
  p_what_we_buy text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor text := private.require_actor();
  v_cached jsonb;
  v_next integer;
  v_id text;
  v_email text := nullif(btrim(coalesce(p_contact_email, '')), '');
  v_result jsonb;
begin
  perform private.require_owner();
  v_cached := private.idem_begin(v_actor, 'create_supplier', p_request_key);
  if v_cached is not null then return v_cached; end if;
  if p_name is null or length(btrim(p_name)) < 2 or length(btrim(p_name)) > 120 then
    perform private.raise_error('validation:supplier_name');
  end if;
  if exists (select 1 from public.suppliers s where lower(btrim(s.name)) = lower(btrim(p_name)) and s.archived_at is null) then
    perform private.raise_error('validation:supplier_exists');
  end if;
  if p_payment_terms_days is not null and (p_payment_terms_days < 0 or p_payment_terms_days > 365) then
    perform private.raise_error('validation:payment_terms');
  end if;
  if v_email is not null and v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    perform private.raise_error('validation:email');
  end if;
  perform pg_advisory_xact_lock(hashtext('create_supplier'));
  select coalesce(max(substr(s.supplier_id, 5)::integer), 0) + 1 into v_next from public.suppliers s;
  if v_next > 99 then perform private.raise_error('validation:supplier_limit'); end if;
  v_id := 'SUP-' || lpad(v_next::text, 2, '0');

  insert into public.suppliers (supplier_id, name, phone, address, what_we_buy, contact_email, contact_email_provenance,
    payment_terms_days, payment_terms_provenance, source, provenance, contact_provenance, contact_updated_by,
    contact_updated_at)
  values (v_id, btrim(p_name), nullif(btrim(coalesce(p_phone, '')), ''), nullif(btrim(coalesce(p_address, '')), ''),
          nullif(btrim(coalesce(p_what_we_buy, '')), ''), v_email, case when v_email is not null then 'owner_entered' end,
          p_payment_terms_days, case when p_payment_terms_days is not null then 'owner_entered' end,
          'owner_entered', 'owner_entered', 'owner_entered', v_actor, now());

  perform private.write_audit(v_actor, 'supplier.create', 'supplier', v_id, null, p_request_key, null,
    jsonb_build_object('name', btrim(p_name), 'payment_terms_days', p_payment_terms_days));
  v_result := jsonb_build_object('ok', true, 'supplier_id', v_id);
  return private.idem_finish(v_actor, p_request_key, v_result);
end;
$$;
revoke all on function public.create_supplier(uuid, text, text, text, text, integer, text) from public, anon;
grant execute on function public.create_supplier(uuid, text, text, text, text, integer, text) to authenticated;

create function public.add_supplier_item(p_request_key uuid, p_supplier_id text, p_item_id text,
  p_pack_description text, p_pack_base_qty numeric, p_pack_cost_cents bigint, p_lead_days integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor text := private.require_actor();
  v_cached jsonb;
  v_id uuid;
  v_result jsonb;
begin
  perform private.require_owner();
  v_cached := private.idem_begin(v_actor, 'add_supplier_item', p_request_key);
  if v_cached is not null then return v_cached; end if;
  if not exists (select 1 from public.suppliers s where s.supplier_id = p_supplier_id and s.archived_at is null) then
    perform private.raise_error('validation:unknown_supplier');
  end if;
  if not exists (select 1 from public.items i where i.item_id = p_item_id and i.is_purchasable) then
    perform private.raise_error('validation:item_not_purchasable', jsonb_build_object('item_id', p_item_id));
  end if;
  if exists (select 1 from public.supplier_items si where si.supplier_id = p_supplier_id and si.item_id = p_item_id
             and si.archived_at is null) then
    perform private.raise_error('validation:supplier_item_exists');
  end if;
  if p_pack_base_qty is null or p_pack_base_qty <= 0 then perform private.raise_error('validation:pack_size'); end if;
  if p_pack_cost_cents is null or p_pack_cost_cents < 0 then perform private.raise_error('validation:pack_cost'); end if;
  if p_lead_days is null or p_lead_days < 0 or p_lead_days > 365 then perform private.raise_error('validation:lead_days'); end if;

  insert into public.supplier_items (supplier_id, item_id, is_primary, pack_description, pack_base_qty, pack_cost_cents,
    unit_cost, cost_basis, procurement_lead_days, lead_time_basis, effective_date, source, provenance, lead_updated_by,
    lead_updated_at)
  values (p_supplier_id, p_item_id, false, nullif(btrim(coalesce(p_pack_description, '')), ''), p_pack_base_qty,
          p_pack_cost_cents, round(p_pack_cost_cents / 100.0 / p_pack_base_qty, 8), 'quoted', p_lead_days,
          'Owner-entered (supplier quote)', private.business_date(), 'owner_entered', 'owner_entered', v_actor, now())
  returning supplier_item_id into v_id;

  perform private.write_audit(v_actor, 'supplier_item.create', 'supplier_item', v_id::text, null, p_request_key, null,
    jsonb_build_object('supplier_id', p_supplier_id, 'item_id', p_item_id, 'pack_base_qty', p_pack_base_qty,
                       'pack_cost_cents', p_pack_cost_cents, 'lead_days', p_lead_days));
  v_result := jsonb_build_object('ok', true, 'supplier_item_id', v_id);
  return private.idem_finish(v_actor, p_request_key, v_result);
end;
$$;
revoke all on function public.add_supplier_item(uuid, text, text, text, numeric, bigint, integer) from public, anon;
grant execute on function public.add_supplier_item(uuid, text, text, text, numeric, bigint, integer) to authenticated;

-- ---------------------------------------------------------------------------
-- 4. Closed purchase orders: received, and every received line invoiced and paid
-- ---------------------------------------------------------------------------
create function public.get_closed_purchase_orders(p_location_id text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_result jsonb;
begin
  perform private.require_actor();
  perform private.require_location_role(p_location_id, array['manager']);
  select jsonb_build_object('po_ids', coalesce(jsonb_agg(p.po_id order by p.po_id), '[]'::jsonb))
  into v_result
  from public.purchase_orders p
  where p.location_id = p_location_id and p.status = 'received'
    and exists (select 1 from public.receipts r join public.receipt_lines rl on rl.receipt_id = r.receipt_id
                where r.po_id = p.po_id)
    and not exists (
      select 1 from public.receipts r join public.receipt_lines rl on rl.receipt_id = r.receipt_id
      where r.po_id = p.po_id
        and not exists (
          select 1 from public.supplier_invoice_lines il
          join public.supplier_invoices i on i.invoice_id = il.invoice_id and il.revision = i.revision
          where il.receipt_line_id = rl.receipt_line_id and i.status = 'paid'));
  return v_result;
end;
$$;
revoke all on function public.get_closed_purchase_orders(text) from public, anon;
grant execute on function public.get_closed_purchase_orders(text) to authenticated;

-- ---------------------------------------------------------------------------
-- 5. Periodic manual review of stock (every 7 days per location)
-- ---------------------------------------------------------------------------
create table public.inventory_reviews (
  review_id uuid primary key default gen_random_uuid(),
  location_id text not null references public.locations (location_id) on delete restrict,
  reviewed_by text not null references public.employees (employee_id) on delete restrict,
  reviewed_at timestamptz not null default now(),
  business_date date not null default private.business_date(),
  items_below_reorder_point integer not null check (items_below_reorder_point >= 0),
  note text,
  request_key uuid
);
create index inventory_reviews_location on public.inventory_reviews (location_id, reviewed_at desc);
create index inventory_reviews_reviewed_by on public.inventory_reviews (reviewed_by);
create trigger inventory_reviews_append_only before update or delete on public.inventory_reviews
  for each row execute function private.forbid_update_delete();
alter table public.inventory_reviews enable row level security;
revoke all on table public.inventory_reviews from anon, authenticated;
grant select on table public.inventory_reviews to authenticated;
create policy inventory_reviews_read on public.inventory_reviews for select to authenticated
  using (location_id in (select private.managed_location_ids()));

create function public.record_inventory_review(p_request_key uuid, p_location_id text, p_note text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor text := private.require_actor();
  v_cached jsonb;
  v_below integer;
  v_id uuid;
  v_result jsonb;
begin
  perform private.require_location_role(p_location_id, array['manager']);
  v_cached := private.idem_begin(v_actor, 'record_inventory_review', p_request_key);
  if v_cached is not null then return v_cached; end if;
  if p_note is not null and length(p_note) > 500 then perform private.raise_error('validation:note'); end if;
  select count(*) into v_below from private.reorder_alert_items(p_location_id);
  insert into public.inventory_reviews (location_id, reviewed_by, items_below_reorder_point, note, request_key)
  values (p_location_id, v_actor, v_below, nullif(btrim(coalesce(p_note, '')), ''), p_request_key)
  returning review_id into v_id;
  perform private.write_audit(v_actor, 'inventory.review', 'inventory_review', v_id::text, p_location_id, p_request_key,
    null, jsonb_build_object('items_below_reorder_point', v_below));
  v_result := jsonb_build_object('ok', true, 'review_id', v_id, 'items_below_reorder_point', v_below);
  return private.idem_finish(v_actor, p_request_key, v_result);
end;
$$;
revoke all on function public.record_inventory_review(uuid, text, text) from public, anon;
grant execute on function public.record_inventory_review(uuid, text, text) to authenticated;

create function public.get_inventory_review_status(p_location_id text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_today date;
  v_last date;
  v_result jsonb;
begin
  perform private.require_actor();
  perform private.require_location_role(p_location_id, array['manager']);
  v_today := private.business_date();
  select max(r.business_date) into v_last from public.inventory_reviews r where r.location_id = p_location_id;
  select jsonb_build_object(
    'location_id', p_location_id,
    'review_every_days', 7,
    'today', v_today,
    'last_review_date', v_last,
    'next_due_date', coalesce(v_last + 7, v_today),
    'overdue', v_last is null or v_last + 7 < v_today,
    'items_below_reorder_point', (select count(*) from private.reorder_alert_items(p_location_id)),
    'recent', coalesce((
      select jsonb_agg(jsonb_build_object('review_id', x.review_id, 'business_date', x.business_date,
               'reviewed_at', x.reviewed_at, 'reviewed_by', x.reviewed_by, 'reviewer_name', x.display_name,
               'items_below_reorder_point', x.items_below_reorder_point, 'note', x.note) order by x.reviewed_at desc)
      from (select r.*, e.display_name from public.inventory_reviews r
            join public.employees e on e.employee_id = r.reviewed_by
            where r.location_id = p_location_id order by r.reviewed_at desc limit 5) x), '[]'::jsonb))
  into v_result;
  return v_result;
end;
$$;
revoke all on function public.get_inventory_review_status(text) from public, anon;
grant execute on function public.get_inventory_review_status(text) to authenticated;

-- ---------------------------------------------------------------------------
-- Demo reset also clears the new tables (they reference suppliers/locations)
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

-- A demo database that already has its sales history gets its PO history now
-- (fresh and reset demos get it from the history import script).
select private.seed_demo_po_history();

create or replace function public.get_schema_version()
returns integer
language sql
immutable
set search_path = ''
as $$
  select 32;
$$;
