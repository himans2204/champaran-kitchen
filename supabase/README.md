# Champaran Kitchen — Supabase Backend, Edge Function & Production Cutover

This folder contains the versioned PostgreSQL migrations (`001`–`008`) and the `submit-order` Edge Function protecting customer order submissions.

## Migrations (apply strictly in filename order)

1. `migrations/202612260001_initial_schema.sql` — Tables (`thalis`, `thali_contents`, `service_schedules`, `thali_availability`, `owner_users`, `orders`, `order_items`), constraints, triggers (Veg scope, non-overlapping Lunch/Dinner schedules, immutable historical order fields), and blank seed rows.
2. `migrations/202612260002_rls_and_storage.sql` — Enables RLS on all tables (default deny), restricts writes and order reads strictly to active owners (`public.is_active_owner()`), and configures the `thali-images` Storage bucket (public read, owner-only writes, `2 MB` max, JPEG/PNG/WebP).
3. `migrations/202612260003_rpc_functions.sql` — Initial `get_public_menu_snapshot()` and `place_order(...)` RPCs.
4. `migrations/202612270001_security_hardening.sql` — Security hardening (`extensions.gen_random_bytes`, 500-char address limit, 10-item cap, fixed `search_path`, revoked `PUBLIC` execute on `normalize_indian_mobile`, `chk_thalis_image_path_safe`).
5. `migrations/202612270002_owner_atomic_rpcs.sql` — Owner-only atomic RPCs: `public.save_thali_menu(...)` and `public.save_service_schedules(...)`.
6. `migrations/202612280001_order_lifecycle_and_idempotency.sql` — Mandatory UUID idempotency, SHA-256 request fingerprinting, advisory locking, `out_for_delivery` (Delivery only), status transition trigger, and single 8-argument `public.place_order(text,text,text,text,text,text,jsonb,uuid)`.
7. `migrations/202612280002_order_rate_limits.sql` — Additive `public.order_rate_limits` table (RLS enabled, `service_role` only) and atomic `public.check_order_rate_limit(jsonb)` RPC storing HMAC-SHA256 hashed bucket keys only (never raw IPs or mobile numbers).
8. `migrations/202612280003_revoke_anon_place_order.sql` — **CUTOVER ONLY (apply last):** Revokes direct `EXECUTE` on `public.place_order(...)` from `public, anon, authenticated` and grants `EXECUTE` strictly to `service_role` so no caller can bypass Turnstile or rate limits.

> **Important:** Apply migration `202612280003_revoke_anon_place_order.sql` **only after** migration `202612280002` is applied, `submit-order` is deployed and verified live, and the Turnstile-enabled frontend passes smoke tests.

## Edge Function: `submit-order`

Source files:
- `supabase/functions/submit-order/index.ts` — Deno entrypoint (`Deno.serve`), env config, and `service_role` RPC wiring.
- `supabase/functions/submit-order/handler.ts` — Runtime-agnostic core handler enforcing:
  1. Exact CORS origin allowlist (never `*`), `Access-Control-Expose-Headers: Retry-After`
  2. `POST` + `application/json` + streaming `8192`-byte body cap
  3. Strict allowlist JSON & field validation (rejects client prices, totals, or IP fields)
  4. Trusted client IP strictly from **`cf-connecting-ip`** (hard-enforced in code; not env-configurable; missing, duplicate, comma-separated, or malformed values fail closed with `503`)
  5. IPv4-mapped IPv6 normalization and IPv6 `/64` rate-limit bucketing (raw IPs/mobiles never stored or logged)
  6. Atomic IP/global rate limits **before** Turnstile `siteverify` (5s timeout, fail closed)
  7. Mobile-number rate limits **only after** Turnstile succeeds
  8. Authoritative `public.place_order(...)` invocation via `service_role`
  9. Sanitized confirmation response (omits `customer_mobile` and `delivery_address`)

### Deployment Command

There is no `supabase/config.toml` in the repository, so **`--no-verify-jwt` must be passed explicitly on every deploy** (or **Verify JWT with legacy secret** toggled **OFF** in the Supabase Dashboard):

```bash
supabase functions deploy submit-order \
  --project-ref <PROJECT_REF> \
  --no-verify-jwt
```

### Required Secrets (Names Only — Never Commit Values)

Set in **Supabase Dashboard → Edge Functions → Secrets** (or `supabase secrets set`):

| Name | Required | Purpose |
|---|---|---|
| `TURNSTILE_SECRET_KEY` | Yes | Real domain-scoped Cloudflare Turnstile secret (staging only: official dummy secret) |
| `RATE_LIMIT_SALT` | Yes | Unique random secret (`>= 16` chars; 32-byte hex recommended) for HMAC-SHA256 rate-limit keys |
| `ALLOWED_ORIGINS` | Yes | Comma-separated exact origins (e.g., `https://yourdomain.com`; no trailing slash, no `*`) |
| `TURNSTILE_ALLOWED_HOSTNAMES` | Yes (prod) | Comma-separated exact hostname(s); required whenever `TURNSTILE_TEST_MODE` is not `"true"` |
| `TURNSTILE_TEST_MODE` | Staging only | `"true"` **only** in staging with Cloudflare dummy keys. **Must be unset or `"false"` in production.** |
| `RL_GLOBAL_5M`, `RL_IP_5M`, `RL_IP_60M`, `RL_MOBILE_10M`, `RL_MOBILE_60M` | Optional | Integer `1..100000` overrides; defaults are `120 / 10 / 30 / 5 / 10` |

`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are auto-injected by the Supabase Edge Runtime. Never copy secret keys into frontend files or Git.

## Owner Authentication & Recovery

1. In **Authentication → Sign In / Providers → Email**, disable public sign-ups (**Allow new users to sign up** = OFF).
2. Create the owner account in **Authentication → Users → Add User**.
3. Insert the authorization row in SQL Editor (replace `<USER_UUID>`):

   ```sql
   insert into public.owner_users (user_id, role, display_name, is_active)
   values ('<USER_UUID>', 'owner', 'Champaran Kitchen Owner', true);
   ```

4. **Password recovery:** There is no in-app password-reset page in `owner.html`. To recover access, update the password directly on the existing user in **Authentication → Users** (do **not** delete/recreate the user, as `on delete cascade` removes the `owner_users` row).

## Storage Bucket: `thali-images`

- Public read, owner-only upload/update/delete.
- Allowed MIME types: `image/jpeg`, `image/png`, `image/webp`.
- Maximum file size: `2 MB` (`2,097,152` bytes).
- Store files at bucket root (e.g., `thali-veg.jpg`, `thali-egg.jpg`, `thali-chicken.jpg`, `thali-mutton.jpg`) and set `public.thalis.image_path` to the matching relative filename.
- `chk_thalis_image_path_safe` and `js/menu-api.js` allow only safe relative paths (no `..` or `\`, max `500` chars) or HTTPS URLs strictly on the project's own Supabase Storage origin.

## Production Cutover Sequence & Rollback

1. Take a production database backup / snapshot.
2. Confirm migrations `001`–`006` are applied, public sign-ups are OFF, `owner_users` has the active owner, and verify:
   ```sql
   select has_function_privilege(
     'service_role',
     'public.place_order(text,text,text,text,text,text,jsonb,uuid)',
     'execute'
   );
   ```
3. Apply `migrations/202612280002_order_rate_limits.sql`.
4. Configure production Edge Function secrets (`TURNSTILE_TEST_MODE` unset/`"false"`).
5. Deploy `submit-order` with `--no-verify-jwt`.
6. Run non-destructive probes against production `submit-order`:
   - Allowed `OPTIONS` returns `204` with `Access-Control-Expose-Headers: Retry-After`; disallowed `Origin` returns `403`.
   - Missing/invalid Turnstile token returns `400`/`403`.
   - Nonexistent `thali_id` returns `400 invalid_cart` (zero orders created).
   - Client-spoofed `CF-Connecting-IP` is blocked by the edge.
   - `public.order_rate_limits` stores only hashed `bucket_key` values.
7. Upload the four real thali JPEGs to production `thali-images` and set `public.thalis.image_path`.
8. Publish real menu items, prices, Veg Lunch/Dinner contents, availability, and IST schedules in the production Owner Dashboard.
9. Deploy the static frontend over **HTTPS** with production `js/config.js` (never committed).
10. Apply `migrations/202612280003_revoke_anon_place_order.sql` as the final cutover step.
11. Confirm direct anonymous `POST /rest/v1/rpc/place_order` returns `401`/`403`, while customer checkout through `submit-order` works end-to-end.

**Emergency rollback** (only if `submit-order` is broken and direct RPC rollback is explicitly approved):

```sql
grant execute on function public.place_order(
  text, text, text, text, text, text, jsonb, uuid
) to anon, authenticated;
```

## Notes

- `payment_preference` (`upi` / `cod`) is stored separately from `payment_status` (`unpaid` / `pending_verification` / `paid` / `refunded`). Selecting UPI never marks an order as paid.
- Periodically review Edge Function logs (`submit-order`) and Supabase backups.
