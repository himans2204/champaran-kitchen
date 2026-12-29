/* ============================================================================
 * Champaran Kitchen — submit-order Edge Function Core Handler (Phase 2E.5A)
 * ----------------------------------------------------------------------------
 * Runtime-agnostic request handler so both Deno (index.ts) and Node.js unit
 * tests exercise the EXACT same validation, ordering, rate-limit, Turnstile,
 * and error-mapping logic.
 *
 * MANDATORY EXECUTION ORDER:
 *   1. Exact CORS allowlist check (never "*") + OPTIONS preflight
 *   2. Require POST + application/json + streaming body <= 8192 bytes
 *   3. Strict JSON parsing + exact key allowlist + field validation
 *   4. Extract client IP strictly from cf-connecting-ip (fail closed)
 *   5. IP + global atomic rate limits BEFORE Turnstile siteverify
 *   6. Server-side Turnstile siteverify (fail closed; 5s timeout)
 *   7. Mobile-number atomic rate limits ONLY AFTER Turnstile succeeds
 *   8. Invoke public.place_order(...) via service_role with 8 allowlisted args
 *   9. Return sanitized confirmation JSON (no mobile, address, or secrets)
 *
 * SECURITY:
 *   - Never logs request bodies, PII, raw IPs, tokens, or secrets.
 *   - Stores/passes ONLY HMAC-SHA256 hashed identifiers to rate-limit RPC.
 * ============================================================================ */

export const MAX_BODY_BYTES = 8192;
export const TURNSTILE_VERIFY_URL =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify";
export const TURNSTILE_EXPECTED_ACTION = "place_order";
export const TURNSTILE_TIMEOUT_MS = 5000;

const NIL_UUID = "00000000-0000-0000-0000-000000000000";
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MOBILE_RE = /^[6-9][0-9]{9}$/;
const IPV4_RE =
  /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const IPV6_GROUP_RE = /^[0-9a-f]{1,4}$/i;

const ALLOWED_TOP_LEVEL_KEYS = new Set([
  "p_customer_name",
  "p_customer_mobile",
  "p_order_type",
  "p_delivery_address",
  "p_special_instructions",
  "p_payment_preference",
  "p_items",
  "p_idempotency_key",
  "turnstile_token",
]);

const ALLOWED_ITEM_KEYS = new Set(["thali_id", "quantity"]);
export const VERIFIED_TRUSTED_IP_HEADER = "cf-connecting-ip";

export interface RateLimitCheck {
  bucket_key: string;
  window_seconds: number;
  max_hits: number;
}

export interface RateLimitResult {
  allowed: boolean;
  retry_after_seconds: number;
  exceeded_bucket_prefix?: string | null;
}

export interface SubmitOrderConfig {
  allowedOrigins: string[];
  turnstileSecretKey: string;
  turnstileAllowedHostnames: string[];
  turnstileTestMode: boolean;
  rateLimitSalt: string;
  trustedIpHeader?: string;
  limits: {
    global5m: number;
    ip5m: number;
    ip60m: number;
    mobile10m: number;
    mobile60m: number;
  };
}

export interface SubmitOrderDeps {
  config: SubmitOrderConfig;
  fetchFn: typeof fetch;
  checkRateLimit: (
    checks: RateLimitCheck[]
  ) => Promise<{ data: RateLimitResult | null; error: { message?: string } | null }>;
  placeOrder: (
    params: Record<string, unknown>
  ) => Promise<{ data: Record<string, unknown> | null; error: { message?: string } | null }>;
  logEvent?: (event: string, meta?: Record<string, string | number | boolean>) => void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function codePointLength(value: string): number {
  return Array.from(value).length;
}

function normalizeMobile(raw: string): string {
  let digits = raw.replace(/[\s\-()]/g, "");
  if (digits.startsWith("+91")) {
    digits = digits.slice(3);
  } else if (digits.length === 12 && digits.startsWith("91")) {
    digits = digits.slice(2);
  } else if (digits.length === 11 && digits.startsWith("0")) {
    digits = digits.slice(1);
  }
  return digits;
}

function parseIpv6Side(
  part: string,
  allowTrailingIpv4: boolean
): number[] | null {
  if (part === "") return [];
  const tokens = part.split(":");
  const groups: number[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.includes(".")) {
      if (!allowTrailingIpv4 || i !== tokens.length - 1 || !IPV4_RE.test(token)) {
        return null;
      }
      const octets = token.split(".").map((o) => Number(o));
      groups.push((octets[0] << 8) | octets[1]);
      groups.push((octets[2] << 8) | octets[3]);
      continue;
    }
    if (!IPV6_GROUP_RE.test(token)) {
      return null;
    }
    groups.push(parseInt(token, 16));
  }
  return groups;
}

function parseIpv6Groups(raw: string): number[] | null {
  if (!raw.includes(":") || raw.includes(":::")) return null;
  if (raw.startsWith(":") && !raw.startsWith("::")) return null;
  if (raw.endsWith(":") && !raw.endsWith("::")) return null;

  const halves = raw.split("::");
  if (halves.length > 2) return null;

  if (halves.length === 1) {
    const full = parseIpv6Side(halves[0], true);
    return full && full.length === 8 ? full : null;
  }

  const left = parseIpv6Side(halves[0], false);
  const right = parseIpv6Side(halves[1], true);
  if (!left || !right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;

  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/**
 * Strictly validates and normalizes an IPv4 or IPv6 address.
 * - Valid IPv4 is returned as dotted-decimal.
 * - IPv4-mapped IPv6 (::ffff:x.x.x.x / ::ffff:aabb:ccdd and expanded forms)
 *   is normalized safely to dotted-decimal IPv4 (x.x.x.x).
 * - Other valid IPv6 addresses are returned in canonical lowercase 8-group form.
 * - Malformed values return null.
 */
export function normalizeIp(value: string): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 45) return null;
  if (IPV4_RE.test(trimmed)) return trimmed;

  const groups = parseIpv6Groups(trimmed);
  if (!groups) return null;

  const isIpv4Mapped =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff;
  if (isIpv4Mapped) {
    const a = (groups[6] >> 8) & 0xff;
    const b = groups[6] & 0xff;
    const c = (groups[7] >> 8) & 0xff;
    const d = groups[7] & 0xff;
    return `${a}.${b}.${c}.${d}`;
  }

  return groups.map((g) => g.toString(16).padStart(4, "0")).join(":");
}

/**
 * Derives the rate-limit identifier for a client IP:
 * - IPv4 (and normalized IPv4-mapped IPv6): exact dotted-decimal IPv4 address.
 * - IPv6: normalized /64 network prefix so rotation within one /64 shares a bucket.
 */
export function toRateLimitIpKey(value: string): string | null {
  const normalized = normalizeIp(value);
  if (!normalized) return null;
  if (IPV4_RE.test(normalized)) return normalized;
  const prefix = normalized.split(":").slice(0, 4).join(":");
  return `${prefix}/64`;
}

/**
 * Extracts client IP strictly from the single verified header `cf-connecting-ip`.
 * Any other header name is rejected. Missing, duplicate, comma-separated, or
 * malformed values return null so callers fail closed with HTTP 503.
 */
export function extractTrustedClientIp(
  headers: Headers,
  trustedIpHeader: string = VERIFIED_TRUSTED_IP_HEADER
): string | null {
  const headerName = String(trustedIpHeader || "").trim().toLowerCase();
  if (headerName !== VERIFIED_TRUSTED_IP_HEADER) {
    return null;
  }
  const raw = headers.get(VERIFIED_TRUSTED_IP_HEADER);
  if (!raw || !raw.trim()) return null;
  return normalizeIp(raw);
}

export async function hmacSha256Hex(
  secret: string,
  message: string
): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  const bytes = new Uint8Array(sig);
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

function buildCorsHeaders(allowedOrigin: string | null): Record<string, string> {
  const base: Record<string, string> = {
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
    Vary: "Origin",
  };
  if (allowedOrigin) {
    base["Access-Control-Allow-Origin"] = allowedOrigin;
    base["Access-Control-Allow-Methods"] = "POST, OPTIONS";
    base["Access-Control-Allow-Headers"] =
      "apikey, authorization, content-type, x-client-info";
    base["Access-Control-Expose-Headers"] = "Retry-After";
    base["Access-Control-Max-Age"] = "600";
  }
  return base;
}

function jsonResponse(
  status: number,
  body: Record<string, unknown>,
  corsHeaders: Record<string, string>,
  extraHeaders?: Record<string, string>
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders,
      ...(extraHeaders || {}),
    },
  });
}

async function readBodyLimited(
  req: Request,
  maxBytes: number
): Promise<{ ok: true; text: string } | { ok: false; reason: "too_large" | "read_error" }> {
  const declaredLen = req.headers.get("content-length");
  if (declaredLen !== null) {
    const parsedLen = Number(declaredLen);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      return { ok: false, reason: "too_large" };
    }
  }

  if (!req.body) {
    return { ok: true, text: "" };
  }

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch (_err) {
          // Ignore cancel error
        }
        return { ok: false, reason: "too_large" };
      }
      chunks.push(value);
    }
  } catch (_err) {
    return { ok: false, reason: "read_error" };
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    combined.set(c, offset);
    offset += c.byteLength;
  }
  return { ok: true, text: new TextDecoder("utf-8", { fatal: true }).decode(combined) };
}

interface ValidatedPayload {
  orderParams: Record<string, unknown>;
  normalizedMobile: string;
  turnstileToken: string;
}

function validateOrderRequestBody(
  raw: unknown
): { ok: true; value: ValidatedPayload } | { ok: false; code: string; error: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, code: "validation", error: "Invalid request payload." };
  }

  for (const key of Object.keys(raw)) {
    if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      return {
        ok: false,
        code: "validation",
        error: "Request contains unexpected fields.",
      };
    }
  }

  if (typeof raw.p_customer_name !== "string") {
    return { ok: false, code: "validation", error: "Please enter a valid customer name (2–120 characters)." };
  }
  const name = raw.p_customer_name.trim();
  if (codePointLength(name) < 2 || codePointLength(name) > 120) {
    return { ok: false, code: "validation", error: "Please enter a valid customer name (2–120 characters)." };
  }

  if (typeof raw.p_customer_mobile !== "string") {
    return { ok: false, code: "validation", error: "Please enter a valid 10-digit Indian mobile number." };
  }
  const mobile = normalizeMobile(raw.p_customer_mobile);
  if (!MOBILE_RE.test(mobile)) {
    return { ok: false, code: "validation", error: "Please enter a valid 10-digit Indian mobile number." };
  }

  if (typeof raw.p_order_type !== "string") {
    return { ok: false, code: "validation", error: "Please choose Delivery or Pickup." };
  }
  const orderType = raw.p_order_type.trim().toLowerCase();
  if (orderType !== "delivery" && orderType !== "pickup") {
    return { ok: false, code: "validation", error: "Please choose Delivery or Pickup." };
  }

  let address: string | null = null;
  if (orderType === "delivery") {
    if (typeof raw.p_delivery_address !== "string") {
      return { ok: false, code: "validation", error: "Please enter your full delivery address." };
    }
    const trimmedAddr = raw.p_delivery_address.trim();
    if (codePointLength(trimmedAddr) < 10 || codePointLength(trimmedAddr) > 500) {
      return { ok: false, code: "validation", error: "Delivery address must be between 10 and 500 characters." };
    }
    address = trimmedAddr;
  } else if (raw.p_delivery_address !== null && raw.p_delivery_address !== undefined) {
    return { ok: false, code: "validation", error: "Delivery address is not allowed for pickup orders." };
  }

  let instructions = "";
  if (raw.p_special_instructions !== undefined && raw.p_special_instructions !== null) {
    if (typeof raw.p_special_instructions !== "string") {
      return { ok: false, code: "validation", error: "Special instructions must be text." };
    }
    instructions = raw.p_special_instructions.trim();
    if (codePointLength(instructions) > 500) {
      return { ok: false, code: "validation", error: "Special instructions must be 500 characters or fewer." };
    }
  }

  if (typeof raw.p_payment_preference !== "string") {
    return { ok: false, code: "validation", error: "Please select UPI or Cash on Delivery." };
  }
  const paymentPref = raw.p_payment_preference.trim().toLowerCase();
  if (paymentPref !== "upi" && paymentPref !== "cod") {
    return { ok: false, code: "validation", error: "Please select UPI or Cash on Delivery." };
  }

  if (typeof raw.p_idempotency_key !== "string") {
    return { ok: false, code: "invalid_key", error: "A valid non-nil UUID idempotency key is required." };
  }
  const idempotencyKey = raw.p_idempotency_key.trim().toLowerCase();
  if (!UUID_RE.test(idempotencyKey) || idempotencyKey === NIL_UUID) {
    return { ok: false, code: "invalid_key", error: "A valid non-nil UUID idempotency key is required." };
  }

  if (typeof raw.turnstile_token !== "string") {
    return { ok: false, code: "bot_check_failed", error: "Please complete the security verification and try again." };
  }
  const turnstileToken = raw.turnstile_token.trim();
  if (turnstileToken.length < 1 || turnstileToken.length > 2048) {
    return { ok: false, code: "bot_check_failed", error: "Please complete the security verification and try again." };
  }

  if (!Array.isArray(raw.p_items) || raw.p_items.length === 0 || raw.p_items.length > 10) {
    return { ok: false, code: "invalid_cart", error: "Cart must contain 1 to 10 item entries." };
  }

  const merged = new Map<string, number>();
  for (const elem of raw.p_items) {
    if (!isPlainObject(elem)) {
      return { ok: false, code: "invalid_cart", error: "Invalid cart item entry." };
    }
    for (const k of Object.keys(elem)) {
      if (!ALLOWED_ITEM_KEYS.has(k)) {
        return { ok: false, code: "validation", error: "Cart item contains unexpected fields." };
      }
    }
    if (typeof elem.thali_id !== "string" || !elem.thali_id.trim()) {
      return { ok: false, code: "invalid_cart", error: "Invalid cart item identifier." };
    }
    if (
      typeof elem.quantity !== "number" ||
      !Number.isInteger(elem.quantity) ||
      elem.quantity < 1 ||
      elem.quantity > 25
    ) {
      return { ok: false, code: "invalid_cart", error: "Each thali quantity must be a whole number between 1 and 25." };
    }
    const id = elem.thali_id.trim();
    merged.set(id, (merged.get(id) || 0) + elem.quantity);
  }

  const canonicalItems: Array<{ thali_id: string; quantity: number }> = [];
  for (const id of Array.from(merged.keys()).sort()) {
    const qty = merged.get(id) || 0;
    if (qty < 1 || qty > 25) {
      return { ok: false, code: "invalid_cart", error: "Total quantity for each thali must be between 1 and 25." };
    }
    canonicalItems.push({ thali_id: id, quantity: qty });
  }

  return {
    ok: true,
    value: {
      orderParams: {
        p_customer_name: name,
        p_customer_mobile: mobile,
        p_order_type: orderType,
        p_delivery_address: address,
        p_special_instructions: instructions,
        p_payment_preference: paymentPref,
        p_items: canonicalItems,
        p_idempotency_key: idempotencyKey,
      },
      normalizedMobile: mobile,
      turnstileToken,
    },
  };
}

function mapPlaceOrderError(message: string): { status: number; code: string; error: string } {
  const lower = message.toLowerCase();
  if (lower.includes("ordering is currently closed") || lower.includes("schedule conflict")) {
    return {
      status: 400,
      code: "closed",
      error: "Ordering is currently closed. Your cart is saved — please try again during active Lunch or Dinner hours.",
    };
  }
  if (lower.includes("sold out")) {
    return {
      status: 400,
      code: "sold_out",
      error: "One or more items in your cart are currently sold out for this service. Please update your cart and try again.",
    };
  }
  if (lower.includes("does not have a price")) {
    return {
      status: 400,
      code: "price_not_set",
      error: "One or more items in your cart do not have a price configured yet. Please update your cart and try again.",
    };
  }
  if (lower.includes("idempotency key conflict")) {
    return {
      status: 400,
      code: "idempotency_conflict",
      error: "Your previous submission key was already used for a different order. Please review your order summary and submit again.",
    };
  }
  if (lower.includes("idempotency key") || lower.includes("invalid input syntax for type uuid")) {
    return {
      status: 400,
      code: "invalid_key",
      error: "Could not verify your order submission key. Your cart is safe — please refresh and try again.",
    };
  }
  if (
    lower.includes("valid customer name") ||
    lower.includes("indian mobile") ||
    lower.includes("order type must be") ||
    lower.includes("delivery address") ||
    lower.includes("special instructions") ||
    lower.includes("payment preference")
  ) {
    return {
      status: 400,
      code: "validation",
      error: "Please check your customer details and try again.",
    };
  }
  if (
    lower.includes("cart is empty") ||
    lower.includes("more than 10 item") ||
    lower.includes("invalid cart item") ||
    lower.includes("quantity") ||
    lower.includes("unknown thali item")
  ) {
    return {
      status: 400,
      code: "invalid_cart",
      error: "Your cart could not be validated against the live menu. Please review your items and try again.",
    };
  }
  return {
    status: 500,
    code: "server_error",
    error: "Could not complete your order right now. Your cart is preserved — please try again.",
  };
}

function sanitizeConfirmation(data: Record<string, unknown>): Record<string, unknown> {
  // Explicit allowlist ensures customer_mobile and delivery_address are never echoed
  return {
    order_reference: data.order_reference,
    service_id: data.service_id,
    service_label: data.service_label,
    order_status: data.order_status,
    payment_preference: data.payment_preference,
    payment_status: data.payment_status,
    order_type: data.order_type,
    subtotal_inr: data.subtotal_inr,
    delivery_charge_inr: data.delivery_charge_inr,
    total_inr: data.total_inr,
    placed_at: data.placed_at,
    timezone: data.timezone,
    idempotent_replay: Boolean(data.idempotent_replay),
    items: data.items,
  };
}

export function createSubmitOrderHandler(deps: SubmitOrderDeps) {
  const { config, fetchFn, checkRateLimit, placeOrder } = deps;
  const log = deps.logEvent || (() => {});
  const allowedOriginSet = new Set(
    config.allowedOrigins.map((o) => o.trim()).filter(Boolean)
  );
  const allowedHostSet = new Set(
    config.turnstileAllowedHostnames
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean)
  );

  return async function handleSubmitOrder(req: Request): Promise<Response> {
    // 1. Exact CORS allowlist (never wildcard "*")
    const origin = req.headers.get("origin");
    const hasOrigin = origin !== null && origin.trim() !== "";
    const matchedOrigin =
      hasOrigin && allowedOriginSet.has(origin.trim()) ? origin.trim() : null;
    const corsHeaders = buildCorsHeaders(matchedOrigin);

    if (req.method === "OPTIONS") {
      if (hasOrigin && !matchedOrigin) {
        log("cors_rejected");
        return jsonResponse(
          403,
          { ok: false, code: "origin_forbidden", error: "Origin is not allowed." },
          corsHeaders
        );
      }
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (hasOrigin && !matchedOrigin) {
      log("cors_rejected");
      return jsonResponse(
        403,
        { ok: false, code: "origin_forbidden", error: "Origin is not allowed." },
        corsHeaders
      );
    }

    // 2. Method & Content-Type checks
    if (req.method !== "POST") {
      return jsonResponse(
        405,
        { ok: false, code: "method_not_allowed", error: "Method not allowed." },
        corsHeaders,
        { Allow: "POST, OPTIONS" }
      );
    }

    const contentType = (req.headers.get("content-type") || "").toLowerCase();
    if (!contentType.includes("application/json")) {
      return jsonResponse(
        415,
        { ok: false, code: "unsupported_media_type", error: "Content-Type must be application/json." },
        corsHeaders
      );
    }

    // Verify required server configuration (fail closed)
    const configuredIpHeader =
      config.trustedIpHeader === undefined
        ? VERIFIED_TRUSTED_IP_HEADER
        : String(config.trustedIpHeader).trim().toLowerCase();
    if (
      !config.turnstileSecretKey ||
      !config.rateLimitSalt ||
      config.rateLimitSalt.length < 16 ||
      configuredIpHeader !== VERIFIED_TRUSTED_IP_HEADER ||
      (!config.turnstileTestMode && allowedHostSet.size === 0)
    ) {
      log("misconfigured_server");
      return jsonResponse(
        503,
        { ok: false, code: "service_unavailable", error: "Order submission service is temporarily unavailable." },
        corsHeaders
      );
    }

    // 3. Streaming body size limit + strict JSON & field validation
    let bodyText = "";
    try {
      const readRes = await readBodyLimited(req, MAX_BODY_BYTES);
      if (!readRes.ok) {
        if (readRes.reason === "too_large") {
          log("payload_too_large");
          return jsonResponse(
            413,
            { ok: false, code: "payload_too_large", error: "Order request is too large." },
            corsHeaders
          );
        }
        return jsonResponse(
          400,
          { ok: false, code: "validation", error: "Could not read request payload." },
          corsHeaders
        );
      }
      bodyText = readRes.text;
    } catch (_err) {
      return jsonResponse(
        400,
        { ok: false, code: "validation", error: "Invalid UTF-8 request payload." },
        corsHeaders
      );
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(bodyText);
    } catch (_err) {
      return jsonResponse(
        400,
        { ok: false, code: "validation", error: "Invalid JSON payload." },
        corsHeaders
      );
    }

    const validated = validateOrderRequestBody(parsedJson);
    if (!validated.ok) {
      log("validation_rejected", { code: validated.code });
      return jsonResponse(
        400,
        { ok: false, code: validated.code, error: validated.error },
        corsHeaders
      );
    }

    // 4. Trusted client IP extraction (strictly cf-connecting-ip only)
    const clientIp = extractTrustedClientIp(req.headers, configuredIpHeader);
    if (!clientIp) {
      log("missing_trusted_ip");
      return jsonResponse(
        503,
        {
          ok: false,
          code: "service_unavailable",
          error: "Order verification is temporarily unavailable. Your cart is saved — please try again shortly.",
        },
        corsHeaders
      );
    }

    // 5. MANDATORY: IP + Global atomic rate limits BEFORE Turnstile verification
    // IPv4 (and normalized IPv4-mapped IPv6) rate-limit per address; IPv6 per /64 prefix.
    const ipRateLimitKey = toRateLimitIpKey(clientIp);
    if (!ipRateLimitKey) {
      log("invalid_rate_limit_ip_key");
      return jsonResponse(
        503,
        {
          ok: false,
          code: "service_unavailable",
          error: "Order verification is temporarily unavailable. Your cart is saved — please try again shortly.",
        },
        corsHeaders
      );
    }
    const ipHash = await hmacSha256Hex(
      config.rateLimitSalt,
      "ip:" + ipRateLimitKey
    );
    const preChecks: RateLimitCheck[] = [
      { bucket_key: "global5:all", window_seconds: 300, max_hits: config.limits.global5m },
      { bucket_key: "ip5:" + ipHash, window_seconds: 300, max_hits: config.limits.ip5m },
      { bucket_key: "ip60:" + ipHash, window_seconds: 3600, max_hits: config.limits.ip60m },
    ];

    let preRl;
    try {
      preRl = await checkRateLimit(preChecks);
    } catch (_err) {
      preRl = { data: null, error: { message: "rpc_exception" } };
    }
    if (preRl.error || !preRl.data || typeof preRl.data.allowed !== "boolean") {
      log("pre_rate_limit_error");
      return jsonResponse(
        503,
        {
          ok: false,
          code: "rate_limit_unavailable",
          error: "Order verification is temporarily unavailable. Your cart is saved — please try again shortly.",
        },
        corsHeaders
      );
    }
    if (!preRl.data.allowed) {
      const retryAfter = Math.max(1, Number(preRl.data.retry_after_seconds) || 60);
      log("rate_limited_pre_turnstile", {
        bucket: String(preRl.data.exceeded_bucket_prefix || "unknown"),
      });
      return jsonResponse(
        429,
        {
          ok: false,
          code: "rate_limited",
          error: "Too many order attempts right now. Please wait a few minutes and try again.",
          retry_after_seconds: retryAfter,
        },
        corsHeaders,
        { "Retry-After": String(retryAfter) }
      );
    }

    // 6. Server-side Cloudflare Turnstile siteverify (FAIL CLOSED)
    let verifyData: Record<string, unknown> | null = null;
    try {
      const form = new URLSearchParams();
      form.set("secret", config.turnstileSecretKey);
      form.set("response", validated.value.turnstileToken);
      form.set("remoteip", clientIp);

      const verifyRes = await fetchFn(TURNSTILE_VERIFY_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: form.toString(),
        signal: AbortSignal.timeout(TURNSTILE_TIMEOUT_MS),
      });

      if (!verifyRes.ok) {
        log("turnstile_http_error", { status: verifyRes.status });
        return jsonResponse(
          503,
          {
            ok: false,
            code: "bot_check_unavailable",
            error: "Order verification is temporarily unavailable. Your cart is saved — please try again shortly.",
          },
          corsHeaders
        );
      }

      const json = await verifyRes.json();
      if (!isPlainObject(json)) {
        log("turnstile_malformed_response");
        return jsonResponse(
          503,
          {
            ok: false,
            code: "bot_check_unavailable",
            error: "Order verification is temporarily unavailable. Your cart is saved — please try again shortly.",
          },
          corsHeaders
        );
      }
      verifyData = json;
    } catch (_err) {
      log("turnstile_network_error");
      return jsonResponse(
        503,
        {
          ok: false,
          code: "bot_check_unavailable",
          error: "Order verification is temporarily unavailable. Your cart is saved — please try again shortly.",
        },
        corsHeaders
      );
    }

    if (verifyData.success !== true) {
      log("turnstile_rejected");
      return jsonResponse(
        403,
        {
          ok: false,
          code: "bot_check_failed",
          error: "Security verification expired or failed. Please complete the check again and retry.",
        },
        corsHeaders
      );
    }

    if (!config.turnstileTestMode) {
      const host =
        typeof verifyData.hostname === "string"
          ? verifyData.hostname.trim().toLowerCase()
          : "";
      const action =
        typeof verifyData.action === "string" ? verifyData.action.trim() : "";

      if (!allowedHostSet.has(host)) {
        log("turnstile_hostname_mismatch");
        return jsonResponse(
          403,
          {
            ok: false,
            code: "bot_check_failed",
            error: "Security verification failed for this site. Please reload and try again.",
          },
          corsHeaders
        );
      }
      if (action !== TURNSTILE_EXPECTED_ACTION) {
        log("turnstile_action_mismatch");
        return jsonResponse(
          403,
          {
            ok: false,
            code: "bot_check_failed",
            error: "Security verification action mismatch. Please complete the check again.",
          },
          corsHeaders
        );
      }
    }

    // 7. MANDATORY: Mobile-number atomic rate limits ONLY AFTER Turnstile succeeds
    const mobileHash = await hmacSha256Hex(
      config.rateLimitSalt,
      "mob:" + validated.value.normalizedMobile
    );
    const mobileChecks: RateLimitCheck[] = [
      { bucket_key: "mob10:" + mobileHash, window_seconds: 600, max_hits: config.limits.mobile10m },
      { bucket_key: "mob60:" + mobileHash, window_seconds: 3600, max_hits: config.limits.mobile60m },
    ];

    let mobRl;
    try {
      mobRl = await checkRateLimit(mobileChecks);
    } catch (_err) {
      mobRl = { data: null, error: { message: "rpc_exception" } };
    }
    if (mobRl.error || !mobRl.data || typeof mobRl.data.allowed !== "boolean") {
      log("mobile_rate_limit_error");
      return jsonResponse(
        503,
        {
          ok: false,
          code: "rate_limit_unavailable",
          error: "Order verification is temporarily unavailable. Your cart is saved — please try again shortly.",
        },
        corsHeaders
      );
    }
    if (!mobRl.data.allowed) {
      const retryAfter = Math.max(1, Number(mobRl.data.retry_after_seconds) || 60);
      log("rate_limited_mobile", {
        bucket: String(mobRl.data.exceeded_bucket_prefix || "unknown"),
      });
      return jsonResponse(
        429,
        {
          ok: false,
          code: "rate_limited",
          error: "Too many order attempts for this mobile number. Please wait a few minutes and try again.",
          retry_after_seconds: retryAfter,
        },
        corsHeaders,
        { "Retry-After": String(retryAfter) }
      );
    }

    // 8. Call authoritative PostgreSQL place_order(...) via service_role
    let rpcRes;
    try {
      rpcRes = await placeOrder(validated.value.orderParams);
    } catch (_err) {
      log("place_order_exception");
      return jsonResponse(
        500,
        {
          ok: false,
          code: "server_error",
          error: "Could not complete your order right now. Your cart is preserved — please try again.",
        },
        corsHeaders
      );
    }

    if (rpcRes.error || !rpcRes.data) {
      const msg = rpcRes.error && typeof rpcRes.error.message === "string"
        ? rpcRes.error.message
        : "";
      const mapped = mapPlaceOrderError(msg);
      log("place_order_rejected", { code: mapped.code });
      return jsonResponse(
        mapped.status,
        { ok: false, code: mapped.code, error: mapped.error },
        corsHeaders
      );
    }

    // 9. Sanitized confirmation response (no mobile, address, or internals)
    log("order_submitted", {
      replay: Boolean(rpcRes.data.idempotent_replay),
      service: String(rpcRes.data.service_id || ""),
    });
    return jsonResponse(200, sanitizeConfirmation(rpcRes.data), corsHeaders);
  };
}
