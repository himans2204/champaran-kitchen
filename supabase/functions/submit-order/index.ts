/* ============================================================================
 * Champaran Kitchen — Supabase Edge Function Entrypoint: submit-order
 * ----------------------------------------------------------------------------
 * Deploy with:
 *   supabase functions deploy submit-order --no-verify-jwt
 *
 * Required secrets (set via Supabase Dashboard or `supabase secrets set`):
 *   - TURNSTILE_SECRET_KEY        (Cloudflare Turnstile secret; test key in staging)
 *   - RATE_LIMIT_SALT             (Random >=16-char secret; 32-byte hex recommended)
 *   - ALLOWED_ORIGINS             (Comma-separated exact origins, no wildcards)
 *   - TURNSTILE_ALLOWED_HOSTNAMES (Comma-separated exact hostnames)
 *
 * Trusted client IP header:
 *   - Enforced strictly in code as `cf-connecting-ip` (not env-configurable).
 *
 * Optional secrets:
 *   - TURNSTILE_TEST_MODE         ("true" ONLY in staging with Cloudflare dummy
 *                                  test keys; NEVER set to "true" in production)
 *   - RL_GLOBAL_5M, RL_IP_5M, RL_IP_60M, RL_MOBILE_10M, RL_MOBILE_60M
 *
 * SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are auto-injected by the runtime.
 * Never place service_role keys in frontend code or committed files.
 * ============================================================================ */

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.8";
import {
  createSubmitOrderHandler,
  type SubmitOrderConfig,
  VERIFIED_TRUSTED_IP_HEADER,
} from "./handler.ts";

function parseCsv(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function parseLimit(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 100000 ? n : fallback;
}

const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";

const config: SubmitOrderConfig = {
  allowedOrigins: parseCsv(Deno.env.get("ALLOWED_ORIGINS")),
  turnstileSecretKey: (Deno.env.get("TURNSTILE_SECRET_KEY") || "").trim(),
  turnstileAllowedHostnames: parseCsv(Deno.env.get("TURNSTILE_ALLOWED_HOSTNAMES")),
  turnstileTestMode:
    (Deno.env.get("TURNSTILE_TEST_MODE") || "").trim().toLowerCase() === "true",
  rateLimitSalt: (Deno.env.get("RATE_LIMIT_SALT") || "").trim(),
  trustedIpHeader: VERIFIED_TRUSTED_IP_HEADER,
  limits: {
    global5m: parseLimit(Deno.env.get("RL_GLOBAL_5M"), 120),
    ip5m: parseLimit(Deno.env.get("RL_IP_5M"), 10),
    ip60m: parseLimit(Deno.env.get("RL_IP_60M"), 30),
    mobile10m: parseLimit(Deno.env.get("RL_MOBILE_10M"), 5),
    mobile60m: parseLimit(Deno.env.get("RL_MOBILE_60M"), 10),
  },
};

const adminClient =
  supabaseUrl && serviceRoleKey
    ? createClient(supabaseUrl, serviceRoleKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      })
    : null;

const handler = createSubmitOrderHandler({
  config,
  fetchFn: fetch,
  checkRateLimit: async (checks) => {
    if (!adminClient) {
      return { data: null, error: { message: "unconfigured" } };
    }
    const res = await adminClient.rpc("check_order_rate_limit", {
      p_checks: checks,
    });
    return { data: res.data, error: res.error };
  },
  placeOrder: async (params) => {
    if (!adminClient) {
      return { data: null, error: { message: "unconfigured" } };
    }
    const res = await adminClient.rpc("place_order", params);
    return { data: res.data, error: res.error };
  },
  logEvent: (event, meta) => {
    // Non-PII operational telemetry only
    console.log(JSON.stringify({ fn: "submit-order", event, ...(meta || {}) }));
  },
});

Deno.serve(handler);
