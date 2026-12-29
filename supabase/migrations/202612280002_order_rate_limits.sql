-- ============================================================================
-- Champaran Kitchen — Migration 007: Atomic Order Rate Limits (Phase 2E.5A)
-- File: supabase/migrations/202612280002_order_rate_limits.sql
-- Target: PostgreSQL 15+ (Supabase)
--
-- Additive migration ONLY. Does NOT revoke direct anon place_order grants yet;
-- cutover lives separately in 202612280003_revoke_anon_place_order.sql so the
-- submit-order Edge Function can be deployed and verified with zero downtime.
--
-- Security model:
--   - Stores ONLY HMAC-SHA256 hashed bucket keys (never raw IPs or mobile numbers).
--   - RLS enabled with zero policies and zero grants to PUBLIC / anon / authenticated.
--   - Atomic RPC public.check_order_rate_limit(p_checks jsonb) is SECURITY DEFINER
--     with fixed search_path and EXECUTE granted strictly to service_role.
--   - Buckets are processed sorted by bucket_key ASC to prevent deadlocks under
--     concurrent bursts.
-- ============================================================================

begin;

create table if not exists public.order_rate_limits (
  bucket_key text not null
    check (char_length(bucket_key) >= 3 and char_length(bucket_key) <= 160),
  window_start timestamptz not null,
  hit_count integer not null check (hit_count > 0),
  primary key (bucket_key, window_start)
);

create index if not exists idx_order_rate_limits_window_start
  on public.order_rate_limits (window_start);

alter table public.order_rate_limits enable row level security;

revoke all on public.order_rate_limits from public, anon, authenticated;
grant select, insert, update, delete on public.order_rate_limits to service_role;

-- ----------------------------------------------------------------------------
-- public.check_order_rate_limit(p_checks jsonb)
--   Input: JSON array (1..10 entries) of:
--     { "bucket_key": "ip5:<hex>", "window_seconds": 300, "max_hits": 10 }
--   Returns:
--     {
--       "allowed": boolean,
--       "retry_after_seconds": integer,
--       "exceeded_bucket_prefix": text | null
--     }
--   Never returns raw bucket keys or hashes.
-- ----------------------------------------------------------------------------
create or replace function public.check_order_rate_limit(p_checks jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_epoch double precision := extract(epoch from v_now);
  v_rec record;
  v_window_start timestamptz;
  v_window_end timestamptz;
  v_count integer;
  v_allowed boolean := true;
  v_retry_after integer := 0;
  v_candidate_retry integer;
  v_exceeded_prefix text := null;
  v_raw jsonb;
  v_key text;
  v_win integer;
  v_max integer;
begin
  if p_checks is null
     or jsonb_typeof(p_checks) <> 'array'
     or jsonb_array_length(p_checks) = 0
     or jsonb_array_length(p_checks) > 10
  then
    raise exception 'p_checks must be a non-empty JSON array of at most 10 buckets.';
  end if;

  -- Validate every check entry strictly before updating any counter
  for v_raw in select value from jsonb_array_elements(p_checks) loop
    if jsonb_typeof(v_raw) <> 'object'
       or jsonb_typeof(v_raw->'bucket_key') is distinct from 'string'
       or jsonb_typeof(v_raw->'window_seconds') is distinct from 'number'
       or jsonb_typeof(v_raw->'max_hits') is distinct from 'number'
    then
      raise exception 'Invalid rate-limit check entry.';
    end if;

    v_key := btrim(v_raw->>'bucket_key');
    if char_length(v_key) < 3 or char_length(v_key) > 160 then
      raise exception 'Invalid rate-limit bucket_key length.';
    end if;

    v_win := (v_raw->>'window_seconds')::numeric::integer;
    if (v_raw->>'window_seconds')::numeric <> v_win or v_win < 1 or v_win > 86400 then
      raise exception 'Invalid rate-limit window_seconds.';
    end if;

    v_max := (v_raw->>'max_hits')::numeric::integer;
    if (v_raw->>'max_hits')::numeric <> v_max or v_max < 1 or v_max > 100000 then
      raise exception 'Invalid rate-limit max_hits.';
    end if;
  end loop;

  -- Process sorted by bucket_key ASC for deterministic lock ordering
  for v_rec in
    select
      btrim(elem->>'bucket_key') as bucket_key,
      (elem->>'window_seconds')::integer as window_seconds,
      (elem->>'max_hits')::integer as max_hits
    from jsonb_array_elements(p_checks) as elem
    order by btrim(elem->>'bucket_key') asc, (elem->>'window_seconds')::integer asc
  loop
    v_window_start := to_timestamp(
      floor(v_epoch / v_rec.window_seconds) * v_rec.window_seconds
    );
    v_window_end := v_window_start + make_interval(secs => v_rec.window_seconds);

    insert into public.order_rate_limits (bucket_key, window_start, hit_count)
    values (v_rec.bucket_key, v_window_start, 1)
    on conflict (bucket_key, window_start)
    do update set hit_count = public.order_rate_limits.hit_count + 1
    returning hit_count into v_count;

    if v_count > v_rec.max_hits then
      v_allowed := false;
      v_candidate_retry := greatest(
        1,
        ceil(extract(epoch from (v_window_end - v_now)))::integer
      );
      if v_candidate_retry > v_retry_after then
        v_retry_after := v_candidate_retry;
        v_exceeded_prefix := split_part(v_rec.bucket_key, ':', 1);
      end if;
    end if;
  end loop;

  -- Opportunistic bounded cleanup (~2% of calls) for rows older than 2 hours
  if random() < 0.02 then
    delete from public.order_rate_limits
     where (bucket_key, window_start) in (
       select bucket_key, window_start
         from public.order_rate_limits
        where window_start < v_now - interval '2 hours'
        limit 200
     );
  end if;

  return jsonb_build_object(
    'allowed', v_allowed,
    'retry_after_seconds', case when v_allowed then 0 else v_retry_after end,
    'exceeded_bucket_prefix', v_exceeded_prefix
  );
end;
$$;

revoke all on function public.check_order_rate_limit(jsonb)
  from public, anon, authenticated;
grant execute on function public.check_order_rate_limit(jsonb)
  to service_role;

commit;
