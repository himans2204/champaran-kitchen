-- ============================================================================
-- Champaran Kitchen — Migration 006: Order Lifecycle & Mandatory Idempotency
-- File: supabase/migrations/202612280001_order_lifecycle_and_idempotency.sql
-- Target: PostgreSQL 15+ (Supabase)
--
-- Stage 2E.4A — Additive, transaction-safe migration. Do NOT edit earlier
-- migrations.
--
-- Summary of changes:
--   1. Adds nullable idempotency_key (uuid) and request_fingerprint (SHA-256
--      hex text) to public.orders with a partial unique index for non-null
--      keys and paired consistency CHECK constraints. Existing historical
--      rows remain untouched with NULL idempotency fields.
--   2. Adds 'out_for_delivery' to public.orders.order_status and adds a table
--      CHECK preventing Pickup orders from ever entering 'out_for_delivery'.
--   3. Updates public.enforce_orders_immutable_fields() to also lock
--      idempotency_key and request_fingerprint against post-insert mutation.
--   4. Adds public.enforce_orders_status_transitions() (BEFORE UPDATE) to
--      enforce valid order_status and payment_status transitions independently,
--      including single-statement updates touching both status columns.
--   5. Drops the old 7-argument public.place_order(...) (preventing bypass
--      and avoiding ambiguous overloads) and creates the single 8-argument
--      public.place_order(..., p_idempotency_key uuid) with:
--        - Mandatory non-null, non-nil UUID idempotency key
--        - Canonical SHA-256 request fingerprint via built-in pg_catalog.sha256
--        - 64-bit transaction-scoped advisory lock per idempotency key
--        - Exact confirmation replay for identical requests (no PII exposed)
--        - Conflict error when reusing a key for a different normalized payload
--        - Deterministic thali_id ordering to prevent lock-order deadlocks
--        - Preserved server-side pricing, ₹0 delivery, IST half-open windows,
--          FOR SHARE locking, Veg/shared content snapshots, and RLS safety
--
-- Security notes:
--   - Does NOT modify any RLS policies or table privileges.
--   - Customer mobile numbers and delivery addresses are NEVER returned by
--     place_order() on either initial creation or idempotent replay.
--   - Note: Rate limiting / bot protection (Turnstile / Edge Function) is
--     a separate pre-launch requirement and is NOT implemented here.
-- ============================================================================

begin;

-- ----------------------------------------------------------------------------
-- 0. Pre-flight schema verification (fail safely on unexpected state)
-- ----------------------------------------------------------------------------
do $$
declare
  v_missing text;
begin
  select string_agg(req, ', ')
    into v_missing
    from unnest(array[
      'public.orders',
      'public.order_items',
      'public.thalis',
      'public.thali_contents',
      'public.thali_availability',
      'public.service_schedules'
    ]) as req
   where to_regclass(req) is null;

  if v_missing is not null then
    raise exception 'Migration aborted: missing required table(s): %', v_missing;
  end if;

  if to_regprocedure('public.normalize_indian_mobile(text)') is null then
    raise exception 'Migration aborted: missing public.normalize_indian_mobile(text).';
  end if;

  if to_regprocedure('public.generate_order_reference(date)') is null then
    raise exception 'Migration aborted: missing public.generate_order_reference(date).';
  end if;

  -- Confirm no existing row violates the upcoming order_status / pickup rules
  if exists (
    select 1
      from public.orders
     where order_status not in (
       'pending', 'confirmed', 'preparing', 'ready',
       'out_for_delivery', 'completed', 'cancelled'
     )
        or (order_status = 'out_for_delivery' and order_type <> 'delivery')
  ) then
    raise exception 'Migration aborted: existing orders contain unexpected status values.';
  end if;
end;
$$;

-- ----------------------------------------------------------------------------
-- 1. Add idempotency columns, CHECK constraints, and unique partial index
--    Historical orders remain valid with both columns set to NULL.
-- ----------------------------------------------------------------------------
alter table public.orders
  add column if not exists idempotency_key uuid,
  add column if not exists request_fingerprint text;

alter table public.orders
  drop constraint if exists chk_orders_request_fingerprint_hex;
alter table public.orders
  add constraint chk_orders_request_fingerprint_hex check (
    request_fingerprint is null
    or request_fingerprint ~ '^[0-9a-f]{64}$'
  );

alter table public.orders
  drop constraint if exists chk_orders_idempotency_pair;
alter table public.orders
  add constraint chk_orders_idempotency_pair check (
    (idempotency_key is null and request_fingerprint is null)
    or (idempotency_key is not null and request_fingerprint is not null)
  );

create unique index if not exists uq_orders_idempotency_key
  on public.orders (idempotency_key)
  where idempotency_key is not null;

-- ----------------------------------------------------------------------------
-- 2. Extend order_status constraint to include 'out_for_delivery' (Delivery only)
--    Dynamically locates the existing unnamed CHECK constraint on order_status
--    so the migration stays safe even if PostgreSQL chose a different name.
-- ----------------------------------------------------------------------------
do $$
declare
  v_count integer := 0;
  v_conname text;
begin
  for v_conname in
    select c.conname
      from pg_constraint c
     where c.conrelid = 'public.orders'::regclass
       and c.contype = 'c'
       and c.conname <> 'chk_orders_out_for_delivery_only_delivery'
       and pg_get_constraintdef(c.oid) ilike '%order_status%'
       and pg_get_constraintdef(c.oid) not ilike '%order_type%'
  loop
    v_count := v_count + 1;
    if v_count > 1 then
      raise exception 'Migration aborted: multiple order_status CHECK constraints found on public.orders.';
    end if;
    execute format('alter table public.orders drop constraint %I', v_conname);
  end loop;

  if v_count = 0 then
    raise exception 'Migration aborted: expected existing order_status CHECK constraint on public.orders was not found.';
  end if;
end;
$$;

alter table public.orders
  add constraint orders_order_status_check check (
    order_status in (
      'pending',
      'confirmed',
      'preparing',
      'ready',
      'out_for_delivery',
      'completed',
      'cancelled'
    )
  );

alter table public.orders
  drop constraint if exists chk_orders_out_for_delivery_only_delivery;
alter table public.orders
  add constraint chk_orders_out_for_delivery_only_delivery check (
    order_status <> 'out_for_delivery' or order_type = 'delivery'
  );

-- ----------------------------------------------------------------------------
-- 3. Update immutability trigger to also lock idempotency_key & fingerprint
--    Trigger order (alphabetical):
--      1. trg_orders_immutable
--      2. trg_orders_status_transitions
--      3. trg_orders_updated_at
-- ----------------------------------------------------------------------------
create or replace function public.enforce_orders_immutable_fields()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
begin
  if new.id is distinct from old.id
    or new.order_reference is distinct from old.order_reference
    or new.service_id is distinct from old.service_id
    or new.customer_name is distinct from old.customer_name
    or new.customer_mobile is distinct from old.customer_mobile
    or new.order_type is distinct from old.order_type
    or new.delivery_address is distinct from old.delivery_address
    or new.special_instructions is distinct from old.special_instructions
    or new.payment_preference is distinct from old.payment_preference
    or new.subtotal_inr is distinct from old.subtotal_inr
    or new.delivery_charge_inr is distinct from old.delivery_charge_inr
    or new.total_inr is distinct from old.total_inr
    or new.timezone is distinct from old.timezone
    or new.placed_at is distinct from old.placed_at
    or new.idempotency_key is distinct from old.idempotency_key
    or new.request_fingerprint is distinct from old.request_fingerprint
  then
    raise exception 'Historical order fields are immutable; only order_status and payment_status may be updated.';
  end if;
  return new;
end;
$$;

-- ----------------------------------------------------------------------------
-- 4. Enforce valid order_status and payment_status transitions independently
--    Runs on every UPDATE to public.orders (both direct RLS updates and RPCs).
--    Handles single-statement updates modifying both columns at once.
--
--    Order status transitions:
--      pending          -> confirmed | cancelled
--      confirmed        -> preparing | cancelled
--      preparing        -> ready     | cancelled
--      ready            -> completed | cancelled         (pickup)
--      ready            -> out_for_delivery | cancelled  (delivery)
--      out_for_delivery -> completed                     (delivery only)
--      completed        -> (terminal)
--      cancelled        -> (terminal)
--
--    Payment status transitions:
--      unpaid               -> pending_verification | paid
--      pending_verification -> paid | unpaid
--      paid                 -> refunded
--      refunded             -> (terminal)
-- ----------------------------------------------------------------------------
create or replace function public.enforce_orders_status_transitions()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
begin
  -- Validate order_status transition independently
  if new.order_status is distinct from old.order_status then
    if new.order_status = 'out_for_delivery' and new.order_type <> 'delivery' then
      raise exception 'Invalid order status: pickup orders cannot enter out_for_delivery.';
    end if;

    case old.order_status
      when 'pending' then
        if new.order_status not in ('confirmed', 'cancelled') then
          raise exception 'Invalid order status transition: % -> %.', old.order_status, new.order_status;
        end if;
      when 'confirmed' then
        if new.order_status not in ('preparing', 'cancelled') then
          raise exception 'Invalid order status transition: % -> %.', old.order_status, new.order_status;
        end if;
      when 'preparing' then
        if new.order_status not in ('ready', 'cancelled') then
          raise exception 'Invalid order status transition: % -> %.', old.order_status, new.order_status;
        end if;
      when 'ready' then
        if old.order_type = 'pickup' then
          if new.order_status not in ('completed', 'cancelled') then
            raise exception 'Invalid pickup order status transition: % -> %.', old.order_status, new.order_status;
          end if;
        elsif old.order_type = 'delivery' then
          if new.order_status not in ('out_for_delivery', 'cancelled') then
            raise exception 'Invalid delivery order status transition: % -> %.', old.order_status, new.order_status;
          end if;
        else
          raise exception 'Invalid order_type for transition: %.', old.order_type;
        end if;
      when 'out_for_delivery' then
        if new.order_status <> 'completed' then
          raise exception 'Invalid order status transition: % -> %.', old.order_status, new.order_status;
        end if;
      when 'completed', 'cancelled' then
        raise exception 'Order is terminal (%) and cannot transition to %.', old.order_status, new.order_status;
      else
        raise exception 'Unexpected current order status: %.', old.order_status;
    end case;
  end if;

  -- Validate payment_status transition independently (even when both columns update together)
  if new.payment_status is distinct from old.payment_status then
    case old.payment_status
      when 'unpaid' then
        if new.payment_status not in ('pending_verification', 'paid') then
          raise exception 'Invalid payment status transition: % -> %.', old.payment_status, new.payment_status;
        end if;
      when 'pending_verification' then
        if new.payment_status not in ('paid', 'unpaid') then
          raise exception 'Invalid payment status transition: % -> %.', old.payment_status, new.payment_status;
        end if;
      when 'paid' then
        if new.payment_status <> 'refunded' then
          raise exception 'Invalid payment status transition: % -> %.', old.payment_status, new.payment_status;
        end if;
      when 'refunded' then
        raise exception 'Payment is terminal (refunded) and cannot transition to %.', new.payment_status;
      else
        raise exception 'Unexpected current payment status: %.', old.payment_status;
    end case;
  end if;

  return new;
end;
$$;

drop trigger if exists trg_orders_status_transitions on public.orders;
create trigger trg_orders_status_transitions
  before update on public.orders
  for each row execute function public.enforce_orders_status_transitions();

-- ----------------------------------------------------------------------------
-- 5. Replace 7-argument place_order() with mandatory 8-argument idempotent RPC
--    - Drops the old 7-arg signature so it can NEVER be invoked to bypass
--      mandatory idempotency and so PostgREST has zero ambiguous overloads.
--    - Uses built-in pg_catalog.sha256(bytea) for the canonical request
--      fingerprint (zero extension schema assumption).
--    - Uses 64-bit pg_advisory_xact_lock(hashtextextended(...)) keyed on
--      p_idempotency_key to serialize concurrent identical submissions cleanly.
--    - Checks existing idempotency_key BEFORE schedule/price/availability checks
--      so legitimate network retries after a boundary or price change still
--      return the original confirmation snapshot when the fingerprint matches.
-- ----------------------------------------------------------------------------
drop function if exists public.place_order(
  text, text, text, text, text, text, jsonb
);

drop function if exists public.place_order(
  text, text, text, text, text, text, jsonb, uuid
);

create function public.place_order(
  p_customer_name text,
  p_customer_mobile text,
  p_order_type text,
  p_delivery_address text,
  p_special_instructions text,
  p_payment_preference text,
  p_items jsonb,
  p_idempotency_key uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_nil_uuid constant uuid := '00000000-0000-0000-0000-000000000000'::uuid;

  v_name text := btrim(coalesce(p_customer_name, ''));
  v_mobile text := public.normalize_indian_mobile(p_customer_mobile);
  v_order_type text := lower(btrim(coalesce(p_order_type, '')));
  v_address text := btrim(coalesce(p_delivery_address, ''));
  v_instructions text := btrim(coalesce(p_special_instructions, ''));
  v_payment_pref text := lower(btrim(coalesce(p_payment_preference, '')));

  v_canonical_items jsonb;
  v_fingerprint text;
  v_existing public.orders%rowtype;
  v_existing_items jsonb;

  v_now_utc timestamptz;
  v_now_ist timestamp without time zone;
  v_ist_date date;
  v_ist_time time without time zone;

  v_lunch public.service_schedules%rowtype;
  v_dinner public.service_schedules%rowtype;
  v_lunch_open boolean := false;
  v_dinner_open boolean := false;
  v_active_service text := null;

  v_item_rec record;
  v_thali public.thalis%rowtype;
  v_avail text;
  v_scope text;
  v_contents jsonb;
  v_line_total numeric(10, 2);
  v_subtotal numeric(10, 2) := 0.00;
  v_delivery_charge constant numeric(10, 2) := 0.00;
  v_total numeric(10, 2) := 0.00;

  v_order_id uuid;
  v_order_ref text;
  v_attempts integer := 0;
  v_constraint text;
  v_prepared_items jsonb := '[]'::jsonb;
  v_qty_num numeric;
  v_qty integer;
  v_raw_item jsonb;
begin
  -- 1. Validate mandatory idempotency UUID (reject NULL and nil UUID)
  if p_idempotency_key is null or p_idempotency_key = v_nil_uuid then
    raise exception 'A valid non-nil UUID idempotency key is required.';
  end if;

  -- 2. Validate customer inputs
  if char_length(v_name) < 2 or char_length(v_name) > 120 then
    raise exception 'Please enter a valid customer name (2–120 characters).';
  end if;

  if v_mobile !~ '^[6-9][0-9]{9}$' then
    raise exception 'Please enter a valid 10-digit Indian mobile number.';
  end if;

  if v_order_type not in ('delivery', 'pickup') then
    raise exception 'Order type must be delivery or pickup.';
  end if;

  if v_order_type = 'delivery' then
    if char_length(v_address) < 10 then
      raise exception 'Please provide a complete delivery address.';
    end if;
    if char_length(v_address) > 500 then
      raise exception 'Delivery address must be 500 characters or fewer.';
    end if;
  else
    v_address := null;
  end if;

  if char_length(v_instructions) > 500 then
    raise exception 'Special instructions must be 500 characters or fewer.';
  end if;

  if v_payment_pref not in ('upi', 'cod') then
    raise exception 'Payment preference must be upi or cod.';
  end if;

  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'Your cart is empty.';
  end if;

  if jsonb_array_length(p_items) > 10 then
    raise exception 'Order cannot contain more than 10 item entries.';
  end if;

  -- 3. Validate each raw element is well-formed (integer qty 1..25)
  for v_raw_item in select value from jsonb_array_elements(p_items) loop
    if jsonb_typeof(v_raw_item) <> 'object'
       or nullif(btrim(coalesce(v_raw_item->>'thali_id', '')), '') is null
       or jsonb_typeof(v_raw_item->'quantity') is distinct from 'number'
    then
      raise exception 'Invalid cart item payload.';
    end if;

    v_qty_num := (v_raw_item->>'quantity')::numeric;
    if v_qty_num <> trunc(v_qty_num) or v_qty_num < 1 or v_qty_num > 25 then
      raise exception 'Each thali quantity must be a whole number between 1 and 25.';
    end if;
  end loop;

  -- 4. Build canonical aggregated item list & SHA-256 request fingerprint.
  --    Duplicate thali_ids are merged and sorted by thali_id ASC so equivalent
  --    submissions yield the exact same digest regardless of item ordering.
  select coalesce(
    jsonb_agg(
      jsonb_build_object('thali_id', x.thali_id, 'quantity', x.total_qty)
      order by x.thali_id asc
    ),
    '[]'::jsonb
  )
  into v_canonical_items
  from (
    select
      btrim(elem->>'thali_id') as thali_id,
      sum((elem->>'quantity')::integer)::integer as total_qty
    from jsonb_array_elements(p_items) as elem
    group by btrim(elem->>'thali_id')
  ) x;

  if exists (
    select 1
      from jsonb_array_elements(v_canonical_items) as ci
     where (ci->>'quantity')::integer < 1 or (ci->>'quantity')::integer > 25
  ) then
    raise exception 'Total quantity for each thali must be between 1 and 25.';
  end if;

  v_fingerprint := encode(
    pg_catalog.sha256(
      convert_to(
        jsonb_build_object(
          'v', 1,
          'customer_name', v_name,
          'customer_mobile', v_mobile,
          'order_type', v_order_type,
          'delivery_address', v_address,
          'special_instructions', v_instructions,
          'payment_preference', v_payment_pref,
          'items', v_canonical_items
        )::text,
        'UTF8'
      )
    ),
    'hex'
  );

  -- 5. Serialize concurrent requests sharing this idempotency key.
  --    Any concurrent duplicate waits here until the first transaction commits
  --    or rolls back, guaranteeing exactly one order row is created.
  perform pg_advisory_xact_lock(
    hashtextextended('champaran_place_order:' || p_idempotency_key::text, 0)
  );

  -- Check existing order BEFORE schedule/price/availability checks so a
  -- legitimate retry after a closing boundary or price edit still returns
  -- the original confirmation snapshot when the fingerprint matches.
  select * into v_existing
    from public.orders
   where idempotency_key = p_idempotency_key;

  if found then
    if v_existing.request_fingerprint is distinct from v_fingerprint then
      raise exception 'Idempotency key conflict: this key was already used for a different order request.';
    end if;

    select coalesce(
      jsonb_agg(
        jsonb_build_object(
          'thali_id', oi.thali_id,
          'thali_name_snapshot', oi.thali_name_snapshot,
          'category_snapshot', oi.category_snapshot,
          'unit_price_snapshot', oi.unit_price_snapshot,
          'quantity', oi.quantity,
          'line_total_snapshot', oi.line_total_snapshot,
          'contents_snapshot', oi.contents_snapshot
        )
        order by oi.thali_id asc nulls last, oi.id asc
      ),
      '[]'::jsonb
    )
    into v_existing_items
    from public.order_items oi
    where oi.order_id = v_existing.id;

    -- Confirmation snapshot intentionally omits customer_mobile & delivery_address
    return jsonb_build_object(
      'order_reference', v_existing.order_reference,
      'service_id', v_existing.service_id,
      'service_label', initcap(v_existing.service_id),
      'order_status', v_existing.order_status,
      'payment_preference', v_existing.payment_preference,
      'payment_status', v_existing.payment_status,
      'order_type', v_existing.order_type,
      'subtotal_inr', v_existing.subtotal_inr,
      'delivery_charge_inr', v_existing.delivery_charge_inr,
      'total_inr', v_existing.total_inr,
      'placed_at', v_existing.placed_at,
      'timezone', v_existing.timezone,
      'idempotent_replay', true,
      'items', v_existing_items
    );
  end if;

  -- 6. Lock schedules and capture authoritative timestamp AFTER lock waits.
  --    Using clock_timestamp() prevents stale transaction-start time from
  --    accepting an order after closing if this call waited on advisory or
  --    schedule locks. The same timestamp is used for schedule validation,
  --    order reference IST date, and orders.placed_at.
  select * into v_lunch  from public.service_schedules where service_id = 'lunch'  for share;
  select * into v_dinner from public.service_schedules where service_id = 'dinner' for share;

  v_now_utc  := clock_timestamp();
  v_now_ist  := v_now_utc at time zone 'Asia/Kolkata';
  v_ist_date := v_now_ist::date;
  v_ist_time := v_now_ist::time;

  if v_lunch.enabled and v_dinner.enabled
     and v_lunch.open_time is not null and v_lunch.close_time is not null
     and v_dinner.open_time is not null and v_dinner.close_time is not null
     and v_lunch.open_time < v_dinner.close_time
     and v_dinner.open_time < v_lunch.close_time
  then
    raise exception 'Service schedule conflict. Ordering is temporarily unavailable.';
  end if;

  v_lunch_open := v_lunch.enabled
    and v_lunch.manual_status = 'auto'
    and v_lunch.open_time is not null
    and v_lunch.close_time is not null
    and v_lunch.close_time > v_lunch.open_time
    and v_ist_time >= v_lunch.open_time
    and v_ist_time < v_lunch.close_time;

  v_dinner_open := v_dinner.enabled
    and v_dinner.manual_status = 'auto'
    and v_dinner.open_time is not null
    and v_dinner.close_time is not null
    and v_dinner.close_time > v_dinner.open_time
    and v_ist_time >= v_dinner.open_time
    and v_ist_time < v_dinner.close_time;

  if v_lunch_open and not v_dinner_open then
    v_active_service := 'lunch';
  elsif v_dinner_open and not v_lunch_open then
    v_active_service := 'dinner';
  else
    raise exception 'Ordering is currently closed.';
  end if;

  -- 7. Build authoritative server-priced snapshots (sorted by thali_id ASC to
  --    guarantee deterministic lock ordering across concurrent multi-item orders)
  for v_item_rec in
    select
      elem->>'thali_id' as thali_id,
      (elem->>'quantity')::integer as total_qty
    from jsonb_array_elements(v_canonical_items) as elem
    order by elem->>'thali_id' asc
  loop
    v_qty := v_item_rec.total_qty;

    select * into v_thali
      from public.thalis
     where id = v_item_rec.thali_id
       for share;

    if not found then
      raise exception 'Unknown thali item: %', v_item_rec.thali_id;
    end if;

    if v_thali.price_inr is null or v_thali.price_inr < 0 then
      raise exception '% does not have a price configured yet.', v_thali.name;
    end if;

    select status into v_avail
      from public.thali_availability
     where thali_id = v_thali.id
       and service_id = v_active_service
       for share;

    if coalesce(v_avail, 'sold_out') <> 'available' then
      raise exception '% is currently sold out for %.', v_thali.name, initcap(v_active_service);
    end if;

    v_scope := case
      when v_thali.has_separate_service_contents then v_active_service
      else 'shared'
    end;

    select coalesce(jsonb_agg(c.item_name order by c.sort_order, c.created_at), '[]'::jsonb)
      into v_contents
      from public.thali_contents c
     where c.thali_id = v_thali.id
       and c.service_scope = v_scope;

    v_line_total := round(v_thali.price_inr * v_qty, 2);
    v_subtotal := round(v_subtotal + v_line_total, 2);

    v_prepared_items := v_prepared_items || jsonb_build_array(jsonb_build_object(
      'thali_id', v_thali.id,
      'thali_name_snapshot', v_thali.name,
      'category_snapshot', v_thali.category,
      'unit_price_snapshot', v_thali.price_inr,
      'quantity', v_qty,
      'line_total_snapshot', v_line_total,
      'contents_snapshot', v_contents
    ));
  end loop;

  -- 7b. Recapture authoritative timestamp AFTER all thali and availability
  --     FOR SHARE locks have been acquired. Revalidate the exact same
  --     v_active_service so a lock wait past closing rejects the order
  --     instead of silently accepting it or switching to another service.
  v_now_utc  := clock_timestamp();
  v_now_ist  := v_now_utc at time zone 'Asia/Kolkata';
  v_ist_date := v_now_ist::date;
  v_ist_time := v_now_ist::time;

  if v_active_service = 'lunch' then
    if not (
      v_lunch.enabled
      and v_lunch.manual_status = 'auto'
      and v_lunch.open_time is not null
      and v_lunch.close_time is not null
      and v_lunch.close_time > v_lunch.open_time
      and v_ist_time >= v_lunch.open_time
      and v_ist_time < v_lunch.close_time
    ) then
      raise exception 'Ordering is currently closed.';
    end if;
  elsif v_active_service = 'dinner' then
    if not (
      v_dinner.enabled
      and v_dinner.manual_status = 'auto'
      and v_dinner.open_time is not null
      and v_dinner.close_time is not null
      and v_dinner.close_time > v_dinner.open_time
      and v_ist_time >= v_dinner.open_time
      and v_ist_time < v_dinner.close_time
    ) then
      raise exception 'Ordering is currently closed.';
    end if;
  else
    raise exception 'Ordering is currently closed.';
  end if;

  v_total := round(v_subtotal + v_delivery_charge, 2);

  -- 8. Insert order with collision-safe reference number.
  --    Retry ONLY on order_reference collisions; re-raise any other unique
  --    violation (e.g., uq_orders_idempotency_key) immediately.
  loop
    v_attempts := v_attempts + 1;
    v_order_ref := public.generate_order_reference(v_ist_date);
    begin
      insert into public.orders (
        order_reference,
        service_id,
        order_status,
        customer_name,
        customer_mobile,
        order_type,
        delivery_address,
        special_instructions,
        payment_preference,
        payment_status,
        subtotal_inr,
        delivery_charge_inr,
        total_inr,
        timezone,
        placed_at,
        idempotency_key,
        request_fingerprint
      )
      values (
        v_order_ref,
        v_active_service,
        'pending',
        v_name,
        v_mobile,
        v_order_type,
        v_address,
        v_instructions,
        v_payment_pref,
        'unpaid',
        v_subtotal,
        v_delivery_charge,
        v_total,
        'Asia/Kolkata',
        v_now_utc,
        p_idempotency_key,
        v_fingerprint
      )
      returning id into v_order_id;
      exit;
    exception when unique_violation then
      get stacked diagnostics v_constraint = constraint_name;
      if v_constraint = 'orders_order_reference_key' and v_attempts < 5 then
        continue;
      end if;
      raise;
    end;
  end loop;

  -- 9. Insert immutable line-item snapshots
  insert into public.order_items (
    order_id,
    thali_id,
    thali_name_snapshot,
    category_snapshot,
    unit_price_snapshot,
    quantity,
    line_total_snapshot,
    contents_snapshot
  )
  select
    v_order_id,
    x.thali_id,
    x.thali_name_snapshot,
    x.category_snapshot,
    x.unit_price_snapshot,
    x.quantity,
    x.line_total_snapshot,
    x.contents_snapshot
  from jsonb_to_recordset(v_prepared_items) as x(
    thali_id text,
    thali_name_snapshot text,
    category_snapshot text,
    unit_price_snapshot numeric(10, 2),
    quantity smallint,
    line_total_snapshot numeric(10, 2),
    contents_snapshot jsonb
  );

  -- 10. Return minimal customer confirmation snapshot (no mobile/address exposed)
  return jsonb_build_object(
    'order_reference', v_order_ref,
    'service_id', v_active_service,
    'service_label', initcap(v_active_service),
    'order_status', 'pending',
    'payment_preference', v_payment_pref,
    'payment_status', 'unpaid',
    'order_type', v_order_type,
    'subtotal_inr', v_subtotal,
    'delivery_charge_inr', v_delivery_charge,
    'total_inr', v_total,
    'placed_at', v_now_utc,
    'timezone', 'Asia/Kolkata',
    'idempotent_replay', false,
    'items', v_prepared_items
  );
end;
$$;

revoke all on function public.place_order(
  text, text, text, text, text, text, jsonb, uuid
) from public;
grant execute on function public.place_order(
  text, text, text, text, text, text, jsonb, uuid
) to anon, authenticated;

commit;
