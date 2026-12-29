-- ============================================================================
-- Champaran Kitchen — Migration 008: Cutover — Revoke Direct place_order Access
-- File: supabase/migrations/202612280003_revoke_anon_place_order.sql
-- Target: PostgreSQL 15+ (Supabase)
--
-- !! DO NOT APPLY YET !!
-- Apply ONLY AFTER:
--   1. 202612280002_order_rate_limits.sql is applied,
--   2. The submit-order Edge Function is deployed with verified secrets and
--      verified TRUSTED_IP_HEADER, AND
--   3. The Turnstile-enabled frontend passes the full staging E2E suite.
--
-- Effect:
--   - Removes direct anonymous & authenticated browser execution of
--     public.place_order(...) so no caller can bypass Turnstile or rate limits.
--   - Grants EXECUTE strictly to service_role (used only inside submit-order).
--   - Does NOT affect owner dashboard RPCs, RLS policies, or order history.
--
-- Emergency rollback (ONLY if Edge Function is broken & immediate rollback
-- to direct RPC is approved):
--   grant execute on function public.place_order(
--     text, text, text, text, text, text, jsonb, uuid
--   ) to anon, authenticated;
-- ============================================================================

begin;

revoke all on function public.place_order(
  text, text, text, text, text, text, jsonb, uuid
) from public, anon, authenticated;

grant execute on function public.place_order(
  text, text, text, text, text, text, jsonb, uuid
) to service_role;

commit;
