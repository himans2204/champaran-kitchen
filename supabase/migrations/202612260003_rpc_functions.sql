-- ============================================================================
-- Champaran Kitchen — Migration 003: Server-Side RPC Functions
-- Target: PostgreSQL 15+ (Supabase)
-- Functions:
--   1. public.get_public_menu_snapshot() — Authoritative IST time, active
--      service status, schedule, and 4 thalis (no client-clock drift).
--   2. public.place_order(...) — Atomic SECURITY DEFINER checkout enforcing
--      IST service windows, overlap safety, availability, server pricing,
--      free delivery (₹0), mobile/address validation, and immutable snapshots.
-- ============================================================================

-- Internal helper: CSPRNG order reference CK-YYYYMMDD-XXXXXX
create or replace function public.generate_order_reference(p_ist_date date)
returns text
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  c_alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_bytes bytea := gen_random_bytes(6);
  v_suffix text := '';
  v_idx integer;
begin
  for i in 0..5 loop
    v_idx := (get_byte(v_bytes, i) % length(c_alphabet)) + 1;
    v_suffix := v_suffix || substr(c_alphabet, v_idx, 1);
  end loop;
  return 'CK-' || to_char(p_ist_date, 'YYYYMMDD') || '-' || v_suffix;
end;
$$;

revoke all on function public.generate_order_reference(date) from public, anon, authenticated;

-- Internal helper: normalize Indian mobile (+91, 91, 0, spaces, dashes)
create or replace function public.normalize_indian_mobile(p_raw text)
returns text
language plpgsql
immutable
as $$
declare
  v_digits text;
begin
  if p_raw is null then
    return '';
  end if;
  v_digits := regexp_replace(p_raw, '[\s\-()]', '', 'g');
  if left(v_digits, 3) = '+91' then
    v_digits := substr(v_digits, 4);
  elsif char_length(v_digits) = 12 and left(v_digits, 2) = '91' then
    v_digits := substr(v_digits, 3);
  elsif char_length(v_digits) = 11 and left(v_digits, 1) = '0' then
    v_digits := substr(v_digits, 2);
  end if;
  return v_digits;
end;
$$;

-- ----------------------------------------------------------------------------
-- 1. Public Menu Snapshot (authoritative server IST time + active service)
-- ----------------------------------------------------------------------------
create or replace function public.get_public_menu_snapshot()
returns jsonb
language plpgsql
stable
security invoker
set search_path = public, pg_temp
as $$
declare
  v_now_utc timestamptz := now();
  v_now_ist timestamp without time zone := v_now_utc at time zone 'Asia/Kolkata';
  v_ist_date date := v_now_ist::date;
  v_ist_time time without time zone := v_now_ist::time;
  v_lunch public.service_schedules%rowtype;
  v_dinner public.service_schedules%rowtype;
  v_conflict boolean := false;
  v_lunch_open boolean := false;
  v_dinner_open boolean := false;
  v_active_service text := null;
  v_active_label text := null;
  v_open_time text := null;
  v_close_time text := null;
  v_reason text := 'outside_window';
  v_any_configured boolean := false;
  v_lunch_paused boolean := false;
  v_dinner_paused boolean := false;
  v_next_window jsonb := null;
  v_thalis jsonb;
begin
  select * into v_lunch  from public.service_schedules where service_id = 'lunch';
  select * into v_dinner from public.service_schedules where service_id = 'dinner';

  v_any_configured :=
    (v_lunch.enabled and v_lunch.open_time is not null and v_lunch.close_time is not null and v_lunch.close_time > v_lunch.open_time)
    or (v_dinner.enabled and v_dinner.open_time is not null and v_dinner.close_time is not null and v_dinner.close_time > v_dinner.open_time);

  if v_lunch.enabled and v_dinner.enabled
     and v_lunch.open_time is not null and v_lunch.close_time is not null
     and v_dinner.open_time is not null and v_dinner.close_time is not null
     and v_lunch.open_time < v_dinner.close_time
     and v_dinner.open_time < v_lunch.close_time
  then
    v_conflict := true;
    v_reason := 'schedule_conflict';
  else
    -- Strict half-open interval: [open_time, close_time)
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
      v_active_label := 'Lunch';
      v_open_time := to_char(v_lunch.open_time, 'HH24:MI');
      v_close_time := to_char(v_lunch.close_time, 'HH24:MI');
      v_reason := 'in_window';
    elsif v_dinner_open and not v_lunch_open then
      v_active_service := 'dinner';
      v_active_label := 'Dinner';
      v_open_time := to_char(v_dinner.open_time, 'HH24:MI');
      v_close_time := to_char(v_dinner.close_time, 'HH24:MI');
      v_reason := 'in_window';
    else
      v_lunch_paused := v_lunch.enabled
        and v_lunch.manual_status = 'closed'
        and v_lunch.open_time is not null
        and v_lunch.close_time is not null
        and v_ist_time >= v_lunch.open_time
        and v_ist_time < v_lunch.close_time;

      v_dinner_paused := v_dinner.enabled
        and v_dinner.manual_status = 'closed'
        and v_dinner.open_time is not null
        and v_dinner.close_time is not null
        and v_ist_time >= v_dinner.open_time
        and v_ist_time < v_dinner.close_time;

      if not v_any_configured then
        v_reason := 'not_configured';
      elsif v_lunch_paused or v_dinner_paused then
        v_reason := 'manually_closed';
      else
        v_reason := 'outside_window';
      end if;

      -- Next upcoming configured window later today (informational only)
      select jsonb_build_object(
        'service_id', s.service_id,
        'label', s.label,
        'open_time', to_char(s.open_time, 'HH24:MI'),
        'close_time', to_char(s.close_time, 'HH24:MI')
      )
      into v_next_window
      from public.service_schedules s
      where s.enabled = true
        and s.manual_status = 'auto'
        and s.open_time is not null
        and s.close_time is not null
        and s.close_time > s.open_time
        and v_ist_time < s.open_time
      order by s.open_time asc
      limit 1;
    end if;
  end if;

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'id', t.id,
      'category', t.category,
      'name', t.name,
      'description', t.description,
      'has_separate_service_contents', t.has_separate_service_contents,
      'price_inr', t.price_inr,
      'image_path', t.image_path,
      'image_placeholder_path', t.image_placeholder_path,
      'availability', jsonb_build_object(
        'lunch', coalesce((select a.status from public.thali_availability a where a.thali_id = t.id and a.service_id = 'lunch'), 'available'),
        'dinner', coalesce((select a.status from public.thali_availability a where a.thali_id = t.id and a.service_id = 'dinner'), 'available')
      ),
      'contents', case
        when t.has_separate_service_contents then
          case
            when v_active_service in ('lunch', 'dinner') then (
              select coalesce(jsonb_agg(c.item_name order by c.sort_order, c.created_at), '[]'::jsonb)
                from public.thali_contents c
               where c.thali_id = t.id
                 and c.service_scope = v_active_service
            )
            else '[]'::jsonb
          end
        else (
          select coalesce(jsonb_agg(c.item_name order by c.sort_order, c.created_at), '[]'::jsonb)
            from public.thali_contents c
           where c.thali_id = t.id
             and c.service_scope = 'shared'
        )
      end
    ) order by t.sort_order
  ), '[]'::jsonb)
  into v_thalis
  from public.thalis t;

  return jsonb_build_object(
    'server_now_utc', v_now_utc,
    'server_date_ist', to_char(v_ist_date, 'YYYY-MM-DD'),
    'server_time_ist', to_char(v_ist_time, 'HH24:MI:SS'),
    'timezone', 'Asia/Kolkata',
    'service_status', jsonb_build_object(
      'is_open', (v_active_service is not null),
      'active_service', v_active_service,
      'active_label', v_active_label,
      'open_time', v_open_time,
      'close_time', v_close_time,
      'reason', v_reason,
      'schedule_conflict', v_conflict,
      'next_window', v_next_window
    ),
    'schedule', jsonb_build_object(
      'lunch', jsonb_build_object(
        'enabled', v_lunch.enabled,
        'manual_status', v_lunch.manual_status,
        'open_time', case when v_lunch.open_time is null then null else to_char(v_lunch.open_time, 'HH24:MI') end,
        'close_time', case when v_lunch.close_time is null then null else to_char(v_lunch.close_time, 'HH24:MI') end
      ),
      'dinner', jsonb_build_object(
        'enabled', v_dinner.enabled,
        'manual_status', v_dinner.manual_status,
        'open_time', case when v_dinner.open_time is null then null else to_char(v_dinner.open_time, 'HH24:MI') end,
        'close_time', case when v_dinner.close_time is null then null else to_char(v_dinner.close_time, 'HH24:MI') end
      )
    ),
    'thalis', v_thalis
  );
end;
$$;

revoke all on function public.get_public_menu_snapshot() from public;
grant execute on function public.get_public_menu_snapshot() to anon, authenticated;

-- ----------------------------------------------------------------------------
-- 2. Atomic Order Placement (all validation & pricing computed server-side)
-- ----------------------------------------------------------------------------
create or replace function public.place_order(
  p_customer_name text,
  p_customer_mobile text,
  p_order_type text,
  p_delivery_address text,
  p_special_instructions text,
  p_payment_preference text,
  p_items jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_name text := btrim(coalesce(p_customer_name, ''));
  v_mobile text := public.normalize_indian_mobile(p_customer_mobile);
  v_order_type text := lower(btrim(coalesce(p_order_type, '')));
  v_address text := btrim(coalesce(p_delivery_address, ''));
  v_instructions text := btrim(coalesce(p_special_instructions, ''));
  v_payment_pref text := lower(btrim(coalesce(p_payment_preference, '')));

  v_now_utc timestamptz := now();
  v_now_ist timestamp without time zone := v_now_utc at time zone 'Asia/Kolkata';
  v_ist_date date := v_now_ist::date;
  v_ist_time time without time zone := v_now_ist::time;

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
  v_prepared_items jsonb := '[]'::jsonb;
  v_qty_num numeric;
  v_qty integer;
  v_raw_item jsonb;
begin
  -- 1. Validate customer inputs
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

  -- 2. Lock schedules and determine authoritative active IST service
  select * into v_lunch  from public.service_schedules where service_id = 'lunch'  for share;
  select * into v_dinner from public.service_schedules where service_id = 'dinner' for share;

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

  -- 3. Validate each raw element is well-formed (integer qty 1..25)
  for v_raw_item in select value from jsonb_array_elements(p_items) loop
    if jsonb_typeof(v_raw_item) <> 'object'
       or nullif(btrim(coalesce(v_raw_item->>'thali_id', '')), '') is null
       or jsonb_typeof(v_raw_item->'quantity') <> 'number'
    then
      raise exception 'Invalid cart item payload.';
    end if;

    v_qty_num := (v_raw_item->>'quantity')::numeric;
    if v_qty_num <> trunc(v_qty_num) or v_qty_num < 1 or v_qty_num > 25 then
      raise exception 'Each thali quantity must be a whole number between 1 and 25.';
    end if;
  end loop;

  -- 4. Aggregate duplicate thali_ids and build authoritative server-priced snapshots
  for v_item_rec in
    select
      btrim(elem->>'thali_id') as thali_id,
      sum((elem->>'quantity')::integer)::integer as total_qty
    from jsonb_array_elements(p_items) as elem
    group by btrim(elem->>'thali_id')
  loop
    v_qty := v_item_rec.total_qty;
    if v_qty < 1 or v_qty > 25 then
      raise exception 'Total quantity for % must be between 1 and 25.', v_item_rec.thali_id;
    end if;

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

  v_total := round(v_subtotal + v_delivery_charge, 2);

  -- 5. Insert order with collision-safe reference number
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
        placed_at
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
        v_now_utc
      )
      returning id into v_order_id;
      exit;
    exception when unique_violation then
      if v_attempts >= 5 then
        raise exception 'Could not generate a unique order reference. Please retry.';
      end if;
    end;
  end loop;

  -- 6. Insert immutable line-item snapshots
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

  -- 7. Return minimal customer confirmation snapshot (no other orders exposed)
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
    'items', v_prepared_items
  );
end;
$$;

revoke all on function public.place_order(
  text, text, text, text, text, text, jsonb
) from public;
grant execute on function public.place_order(
  text, text, text, text, text, text, jsonb
) to anon, authenticated;
