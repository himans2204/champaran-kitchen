-- ============================================================================
-- Champaran Kitchen — Migration 005: Atomic Owner-Only RPC Functions
-- File: supabase/migrations/202612270002_owner_atomic_rpcs.sql
-- Target: PostgreSQL 15+ (Supabase)
--
-- Adds two atomic owner-only RPC functions so owner dashboard saves succeed
-- or fail as a single transaction (no partial wipes or transient overlap errors):
--   1. public.save_thali_menu(p_thalis jsonb)
--   2. public.save_service_schedules(p_lunch jsonb, p_dinner jsonb)
--
-- Security Model:
--   - Both functions are SECURITY INVOKER with fixed search_path = public, pg_temp.
--     Using SECURITY INVOKER means every table write still passes through all
--     existing RLS policies, column-level grants, CHECK constraints, and triggers.
--   - Both explicitly verify public.is_active_owner() at entry and fail closed
--     for non-owners, staff, inactive accounts, and anonymous callers.
--   - EXECUTE is revoked from PUBLIC and anon and granted only to authenticated.
--   - Does NOT modify existing migrations, policies, tables, or image_path.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. public.save_thali_menu(p_thalis jsonb)
--    Atomically updates name, description, single shared price_inr, food
--    contents (Veg: separate lunch/dinner; Egg/Chicken/Mutton: shared), and
--    independent Lunch/Dinner availability for 1..4 thalis.
--    Note: image_path is intentionally untouched (managed via Storage uploads).
-- ----------------------------------------------------------------------------
create or replace function public.save_thali_menu(p_thalis jsonb)
returns jsonb
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_now timestamptz := now();
  v_item jsonb;
  v_thali_id text;
  v_thali public.thalis%rowtype;
  v_name text;
  v_description text;
  v_price numeric(10, 2);
  v_price_type text;
  v_avail_obj jsonb;
  v_lunch_avail text;
  v_dinner_avail text;
  v_scope text;
  v_content_arr jsonb;
  v_elem jsonb;
  v_item_name text;
  v_sort smallint;
  v_seen_ids text[] := array[]::text[];
  v_updated_count integer := 0;
  v_scopes text[];
  v_cbs jsonb;
begin
  -- Explicit authorization check (in addition to RLS + column grants)
  if auth.uid() is null or not public.is_active_owner() then
    raise exception 'Unauthorized: active owner access required.';
  end if;

  if p_thalis is null
     or jsonb_typeof(p_thalis) <> 'array'
     or jsonb_array_length(p_thalis) = 0
     or jsonb_array_length(p_thalis) > 4
  then
    raise exception 'p_thalis must be a JSON array containing 1 to 4 thali entries.';
  end if;

  -- Process each thali entry inside the caller's single implicit transaction.
  -- Any RAISE EXCEPTION rolls back every prior UPDATE/DELETE/INSERT in this call.
  for v_item in select value from jsonb_array_elements(p_thalis) loop
    if jsonb_typeof(v_item) <> 'object' then
      raise exception 'Each thali entry must be a JSON object.';
    end if;

    v_thali_id := btrim(coalesce(v_item->>'id', ''));
    if v_thali_id = '' then
      raise exception 'Each thali entry must include a valid id.';
    end if;

    if v_thali_id = any(v_seen_ids) then
      raise exception 'Duplicate thali id in payload: %', v_thali_id;
    end if;
    v_seen_ids := array_append(v_seen_ids, v_thali_id);

    -- Lock target thali row to serialize concurrent menu edits
    select * into v_thali
      from public.thalis
     where id = v_thali_id
       for update;

    if not found then
      raise exception 'Unknown thali id: %', v_thali_id;
    end if;

    -- Validate name (matches table CHECK: trimmed length 2..80)
    if not (v_item ? 'name') or jsonb_typeof(v_item->'name') <> 'string' then
      raise exception '%: name must be a string.', v_thali_id;
    end if;
    v_name := btrim(v_item->>'name');
    if char_length(v_name) < 2 or char_length(v_name) > 80 then
      raise exception '%: name must be between 2 and 80 characters.', v_thali_id;
    end if;

    -- Validate description (matches table CHECK: length <= 400).
    -- Omitting the key preserves the existing description; null or "" clears it.
    if v_item ? 'description' then
      if jsonb_typeof(v_item->'description') not in ('string', 'null') then
        raise exception '%: description must be a string or null.', v_thali_id;
      end if;
      v_description := btrim(coalesce(v_item->>'description', ''));
      if char_length(v_description) > 400 then
        raise exception '%: description must be 400 characters or fewer.', v_thali_id;
      end if;
    else
      v_description := v_thali.description;
    end if;

    -- Validate single shared price_inr (null or non-negative number)
    if v_item ? 'price_inr' then
      v_price_type := jsonb_typeof(v_item->'price_inr');
      if v_price_type = 'null' then
        v_price := null;
      elsif v_price_type = 'number' then
        v_price := round((v_item->>'price_inr')::numeric, 2);
        if v_price < 0 then
          raise exception '%: price_inr must be non-negative.', v_thali_id;
        end if;
      else
        raise exception '%: price_inr must be a number or null.', v_thali_id;
      end if;
    else
      v_price := v_thali.price_inr;
    end if;

    -- Validate independent Lunch & Dinner availability
    v_avail_obj := v_item->'availability';
    if v_avail_obj is null or jsonb_typeof(v_avail_obj) <> 'object' then
      raise exception '%: availability object with lunch and dinner is required.', v_thali_id;
    end if;

    v_lunch_avail := coalesce(v_avail_obj->>'lunch', '');
    v_dinner_avail := coalesce(v_avail_obj->>'dinner', '');
    if v_lunch_avail not in ('available', 'sold_out')
       or v_dinner_avail not in ('available', 'sold_out')
    then
      raise exception '%: lunch and dinner availability must be available or sold_out.', v_thali_id;
    end if;

    -- Update thali metadata (image_path intentionally preserved)
    update public.thalis
       set name = v_name,
           description = v_description,
           price_inr = v_price
     where id = v_thali_id;

    -- Replace contents while preserving Veg (lunch/dinner) vs shared scopes
    if v_thali.has_separate_service_contents then
      v_cbs := v_item->'contents_by_service';
      if v_cbs is null or jsonb_typeof(v_cbs) <> 'object' then
        raise exception '%: contents_by_service object (lunch and dinner arrays) is required.', v_thali_id;
      end if;
      if coalesce(jsonb_typeof(v_cbs->'lunch'), '') <> 'array'
         or coalesce(jsonb_typeof(v_cbs->'dinner'), '') <> 'array'
      then
        raise exception '%: contents_by_service.lunch and .dinner must both be JSON arrays.', v_thali_id;
      end if;

      delete from public.thali_contents
       where thali_id = v_thali_id;

      v_scopes := array['lunch', 'dinner'];
      foreach v_scope in array v_scopes loop
        v_content_arr := v_cbs->v_scope;
        if jsonb_array_length(v_content_arr) > 50 then
          raise exception '% (%): cannot exceed 50 content items.', v_thali_id, v_scope;
        end if;

        v_sort := 0;
        for v_elem in select value from jsonb_array_elements(v_content_arr) loop
          if jsonb_typeof(v_elem) <> 'string' then
            raise exception '% (%): each content item must be a string.', v_thali_id, v_scope;
          end if;
          v_item_name := btrim(v_elem #>> '{}');
          if char_length(v_item_name) < 1 or char_length(v_item_name) > 120 then
            raise exception '% (%): each content item must be 1 to 120 characters.', v_thali_id, v_scope;
          end if;
          v_sort := v_sort + 1;
          insert into public.thali_contents (thali_id, service_scope, item_name, sort_order)
          values (v_thali_id, v_scope, v_item_name, v_sort);
        end loop;
      end loop;
    else
      v_content_arr := v_item->'shared_contents';
      if v_content_arr is null or jsonb_typeof(v_content_arr) <> 'array' then
        raise exception '%: shared_contents JSON array is required.', v_thali_id;
      end if;
      if jsonb_array_length(v_content_arr) > 50 then
        raise exception '%: cannot exceed 50 shared content items.', v_thali_id;
      end if;

      delete from public.thali_contents
       where thali_id = v_thali_id;

      v_sort := 0;
      for v_elem in select value from jsonb_array_elements(v_content_arr) loop
        if jsonb_typeof(v_elem) <> 'string' then
          raise exception '%: each shared content item must be a string.', v_thali_id;
        end if;
        v_item_name := btrim(v_elem #>> '{}');
        if char_length(v_item_name) < 1 or char_length(v_item_name) > 120 then
          raise exception '%: each shared content item must be 1 to 120 characters.', v_thali_id;
        end if;
        v_sort := v_sort + 1;
        insert into public.thali_contents (thali_id, service_scope, item_name, sort_order)
        values (v_thali_id, 'shared', v_item_name, v_sort);
      end loop;
    end if;

    -- Update both Lunch and Dinner availability rows
    update public.thali_availability
       set status = v_lunch_avail
     where thali_id = v_thali_id
       and service_id = 'lunch';
    if not found then
      raise exception 'Missing Lunch availability row for %.', v_thali_id;
    end if;

    update public.thali_availability
       set status = v_dinner_avail
     where thali_id = v_thali_id
       and service_id = 'dinner';
    if not found then
      raise exception 'Missing Dinner availability row for %.', v_thali_id;
    end if;

    v_updated_count := v_updated_count + 1;
  end loop;

  return jsonb_build_object(
    'ok', true,
    'updated_count', v_updated_count,
    'updated_at', v_now
  );
end;
$$;

revoke all on function public.save_thali_menu(jsonb)
  from public, anon;
grant execute on function public.save_thali_menu(jsonb)
  to authenticated;

-- ----------------------------------------------------------------------------
-- 2. public.save_service_schedules(p_lunch jsonb, p_dinner jsonb)
--    Atomically updates both Lunch and Dinner daily Asia/Kolkata schedules.
--    Validates required times when enabled, close_time > open_time, allowed
--    manual_status ('auto' | 'closed'), and non-overlapping half-open windows
--    [open_time, close_time). Adjacent boundaries (e.g., 15:00) are permitted.
--
--    Because trg_service_schedules_no_overlap runs BEFORE UPDATE FOR EACH ROW,
--    shifting both windows in a single publish would otherwise fail on the
--    first row against the other row's stale value. Inside this single atomic
--    transaction (under the same advisory lock used by the trigger), we:
--      1. Validate both final schedules completely first.
--      2. Temporarily set enabled = false on both rows (never visible to other
--         sessions under PostgreSQL MVCC; rolled back on any error).
--      3. Apply final Lunch row, then final Dinner row (so the existing
--         trigger also re-verifies non-overlap as defense-in-depth).
-- ----------------------------------------------------------------------------
create or replace function public.save_service_schedules(
  p_lunch jsonb,
  p_dinner jsonb
)
returns jsonb
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_now timestamptz := now();
  v_time_re constant text := '^([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9])?$';

  v_l_enabled boolean;
  v_l_manual text;
  v_l_open_raw text;
  v_l_close_raw text;
  v_l_open time without time zone := null;
  v_l_close time without time zone := null;

  v_d_enabled boolean;
  v_d_manual text;
  v_d_open_raw text;
  v_d_close_raw text;
  v_d_open time without time zone := null;
  v_d_close time without time zone := null;
begin
  -- Explicit authorization check (in addition to RLS + column grants)
  if auth.uid() is null or not public.is_active_owner() then
    raise exception 'Unauthorized: active owner access required.';
  end if;

  if p_lunch is null or jsonb_typeof(p_lunch) <> 'object'
     or p_dinner is null or jsonb_typeof(p_dinner) <> 'object'
  then
    raise exception 'Both lunch and dinner schedule objects are required.';
  end if;

  -- Validate Lunch fields
  if coalesce(jsonb_typeof(p_lunch->'enabled'), '') <> 'boolean' then
    raise exception 'Lunch enabled must be a boolean.';
  end if;
  v_l_enabled := (p_lunch->>'enabled')::boolean;

  v_l_manual := coalesce(p_lunch->>'manual_status', '');
  if v_l_manual not in ('auto', 'closed') then
    raise exception 'Lunch manual_status must be auto or closed.';
  end if;

  if p_lunch ? 'open_time' and jsonb_typeof(p_lunch->'open_time') not in ('string', 'null') then
    raise exception 'Lunch open_time must be a string or null.';
  end if;
  if p_lunch ? 'close_time' and jsonb_typeof(p_lunch->'close_time') not in ('string', 'null') then
    raise exception 'Lunch close_time must be a string or null.';
  end if;

  v_l_open_raw := nullif(btrim(coalesce(p_lunch->>'open_time', '')), '');
  v_l_close_raw := nullif(btrim(coalesce(p_lunch->>'close_time', '')), '');

  if v_l_open_raw is not null then
    if v_l_open_raw !~ v_time_re then
      raise exception 'Lunch open_time must be in HH:MM or HH:MM:SS format.';
    end if;
    v_l_open := v_l_open_raw::time without time zone;
  end if;

  if v_l_close_raw is not null then
    if v_l_close_raw !~ v_time_re then
      raise exception 'Lunch close_time must be in HH:MM or HH:MM:SS format.';
    end if;
    v_l_close := v_l_close_raw::time without time zone;
  end if;

  if v_l_enabled then
    if v_l_open is null or v_l_close is null then
      raise exception 'Lunch is enabled, so both opening and closing times are required.';
    end if;
  end if;

  if v_l_open is not null and v_l_close is not null and v_l_close <= v_l_open then
    raise exception 'Lunch closing time must be after its opening time.';
  end if;

  -- Validate Dinner fields
  if coalesce(jsonb_typeof(p_dinner->'enabled'), '') <> 'boolean' then
    raise exception 'Dinner enabled must be a boolean.';
  end if;
  v_d_enabled := (p_dinner->>'enabled')::boolean;

  v_d_manual := coalesce(p_dinner->>'manual_status', '');
  if v_d_manual not in ('auto', 'closed') then
    raise exception 'Dinner manual_status must be auto or closed.';
  end if;

  if p_dinner ? 'open_time' and jsonb_typeof(p_dinner->'open_time') not in ('string', 'null') then
    raise exception 'Dinner open_time must be a string or null.';
  end if;
  if p_dinner ? 'close_time' and jsonb_typeof(p_dinner->'close_time') not in ('string', 'null') then
    raise exception 'Dinner close_time must be a string or null.';
  end if;

  v_d_open_raw := nullif(btrim(coalesce(p_dinner->>'open_time', '')), '');
  v_d_close_raw := nullif(btrim(coalesce(p_dinner->>'close_time', '')), '');

  if v_d_open_raw is not null then
    if v_d_open_raw !~ v_time_re then
      raise exception 'Dinner open_time must be in HH:MM or HH:MM:SS format.';
    end if;
    v_d_open := v_d_open_raw::time without time zone;
  end if;

  if v_d_close_raw is not null then
    if v_d_close_raw !~ v_time_re then
      raise exception 'Dinner close_time must be in HH:MM or HH:MM:SS format.';
    end if;
    v_d_close := v_d_close_raw::time without time zone;
  end if;

  if v_d_enabled then
    if v_d_open is null or v_d_close is null then
      raise exception 'Dinner is enabled, so both opening and closing times are required.';
    end if;
  end if;

  if v_d_open is not null and v_d_close is not null and v_d_close <= v_d_open then
    raise exception 'Dinner closing time must be after its opening time.';
  end if;

  -- Validate half-open interval non-overlap [open_time, close_time)
  -- Adjacent boundaries (e.g., Lunch 11:00–15:00 & Dinner 15:00–22:00) are allowed.
  if v_l_enabled and v_d_enabled
     and v_l_open < v_d_close
     and v_d_open < v_l_close
  then
    raise exception
      'Schedule overlap: Lunch (%–%) overlaps with Dinner (%–%).',
      to_char(v_l_open, 'HH24:MI'),
      to_char(v_l_close, 'HH24:MI'),
      to_char(v_d_open, 'HH24:MI'),
      to_char(v_d_close, 'HH24:MI');
  end if;

  -- Serialize concurrent schedule edits using the same lock as the trigger
  perform pg_advisory_xact_lock(hashtext('champaran_service_schedules_lock'));

  -- Lock both rows and ensure they exist
  perform 1
    from public.service_schedules
   where service_id in ('lunch', 'dinner')
     for update;

  if (select count(*) from public.service_schedules where service_id in ('lunch', 'dinner')) <> 2 then
    raise exception 'Expected both lunch and dinner schedule rows to exist.';
  end if;

  -- Step A: Temporarily disable both inside this transaction so shifting both
  -- windows together never collides with the other row's stale pre-update times.
  update public.service_schedules
     set enabled = false
   where service_id in ('lunch', 'dinner');

  -- Step B: Write final Lunch and Dinner values (timezone Asia/Kolkata untouched).
  -- Updating Dinner triggers trg_service_schedules_no_overlap against the new Lunch row.
  update public.service_schedules
     set enabled = v_l_enabled,
         manual_status = v_l_manual,
         open_time = v_l_open,
         close_time = v_l_close
   where service_id = 'lunch';

  update public.service_schedules
     set enabled = v_d_enabled,
         manual_status = v_d_manual,
         open_time = v_d_open,
         close_time = v_d_close
   where service_id = 'dinner';

  return jsonb_build_object(
    'ok', true,
    'timezone', 'Asia/Kolkata',
    'updated_at', v_now,
    'schedule', jsonb_build_object(
      'lunch', jsonb_build_object(
        'enabled', v_l_enabled,
        'manual_status', v_l_manual,
        'open_time', case
          when v_l_open is null then null
          when extract(second from v_l_open) = 0 then to_char(v_l_open, 'HH24:MI')
          else to_char(v_l_open, 'HH24:MI:SS')
        end,
        'close_time', case
          when v_l_close is null then null
          when extract(second from v_l_close) = 0 then to_char(v_l_close, 'HH24:MI')
          else to_char(v_l_close, 'HH24:MI:SS')
        end
      ),
      'dinner', jsonb_build_object(
        'enabled', v_d_enabled,
        'manual_status', v_d_manual,
        'open_time', case
          when v_d_open is null then null
          when extract(second from v_d_open) = 0 then to_char(v_d_open, 'HH24:MI')
          else to_char(v_d_open, 'HH24:MI:SS')
        end,
        'close_time', case
          when v_d_close is null then null
          when extract(second from v_d_close) = 0 then to_char(v_d_close, 'HH24:MI')
          else to_char(v_d_close, 'HH24:MI:SS')
        end
      )
    )
  );
end;
$$;

revoke all on function public.save_service_schedules(jsonb, jsonb)
  from public, anon;
grant execute on function public.save_service_schedules(jsonb, jsonb)
  to authenticated;
