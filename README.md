# Champaran Kitchen

**Ghar jaisa khana.**

A responsive static HTML/CSS/JavaScript restaurant website and owner dashboard for Champaran Kitchen, backed by Supabase (PostgreSQL, Auth, Storage, and Edge Functions) with Cloudflare Turnstile and atomic server-side rate limiting.

## Architecture

- **Frontend:** Plain HTML5, CSS3, and vanilla JavaScript (no build step or framework).
  - `index.html` — Customer menu, live service status (IST), cart, checkout, order summary, Turnstile verification, and confirmation.
  - `owner.html` — Protected owner dashboard for order management, menu/availability editing, and Lunch/Dinner schedules.
- **Backend:** Supabase (`ap-south-1` / Mumbai recommended):
  - **PostgreSQL + RLS:** Public read-only menu snapshot; owner-only writes and order reads via `public.owner_users` (`role = 'owner'` and `is_active = true`).
  - **Auth:** Email/password owner login (`js/owner-auth.js`); public sign-ups disabled.
  - **Storage:** Public-read `thali-images` bucket (`2 MB` max, JPEG/PNG/WebP), owner-only writes.
  - **Edge Function:** `supabase/functions/submit-order/` (`index.ts` + `handler.ts`) — the protected customer order submission entrypoint enforcing CORS allowlisting, request-size caps, strict schema validation, `cf-connecting-ip`, HMAC-SHA256 rate limits, server-side Turnstile verification, and idempotent `public.place_order(...)`.

See [supabase/README.md](supabase/README.md) for migrations `001`–`008`, secrets checklist, Edge Function deployment, and the production cutover sequence.

## Key Features

### Customer Website (`index.html`)
- Live menu loaded read-only from Supabase (`js/menu-api.js`) with stale-refresh safety (ordering pauses if background refresh fails).
- Four thali categories: **Veg**, **Egg**, **Chicken**, and **Mutton**.
- Separate Lunch/Dinner contents for **Veg Thali**; shared contents for **Egg**, **Chicken**, and **Mutton**.
- Independent Lunch and Dinner availability per thali, authoritative `Asia/Kolkata` (IST) half-open windows, and manual closure override.
- Cross-tab-safe cart (`js/cart.js`) using Web Locks (`navigator.locks`; fails closed if unavailable or on non-HTTPS origins).
- Mandatory UUID idempotency with `sessionStorage` recovery (`js/main.js`, `js/order-api.js`) so retries reuse the same key safely without creating duplicate orders.
- Free delivery (`₹0`), Delivery vs. Pickup address handling, and `UPI` / `COD` recorded as preferences only (no online payment gateway connected).
- Browser-side order request timeout (`20s`) using `AbortController`, preserving both cart and idempotency key on timeout.

### Owner Dashboard (`owner.html`)
- Supabase Auth email/password gate (`js/owner-auth.js`) requiring an active `owner` record in `public.owner_users` (no public registration; staff accounts blocked).
- Orders view (`js/owner-orders.js`) with status/service filters, 30s auto-refresh while visible, enforced Delivery vs. Pickup status transitions, two-step inline cancellation, and read-only payment status.
- Atomic menu and schedule publishing (`js/owner-api.js`) via `save_thali_menu(...)` and `save_service_schedules(...)`.
- Photo upload controls in the dashboard are intentionally disabled; thali photos are managed via the Supabase Storage `thali-images` bucket and `public.thalis.image_path`.

## Configuration & Local Development

1. Copy the config template (do **not** commit `js/config.js`):

   ```bash
   cp js/config.example.js js/config.js
   ```

2. Populate only public browser-safe values in `js/config.js`:
   - `supabaseUrl` — Your Supabase Project URL (`https://<project-ref>.supabase.co`)
   - `supabasePublishableKey` — Public publishable / anon key (never a `service_role` or secret key)
   - `turnstileSiteKey` — Public Cloudflare Turnstile site key

3. Start a local static server:

   ```bash
   python3 -m http.server 4173 --bind 127.0.0.1
   ```

   - Customer site: `http://127.0.0.1:4173/`
   - Owner dashboard: `http://127.0.0.1:4173/owner.html`

> **HTTPS requirement:** In production, serve over **HTTPS**. Both `crypto.randomUUID()` and Web Locks (`navigator.locks`) require a secure browser context.

## Pre-Launch Items Still Requiring Real Data

Before opening production traffic:
- Replace shop contact placeholders in `index.html` (address, phone number, opening hours).
- Publish real menu names, descriptions, prices, Veg Lunch/Dinner items, availability, and IST schedules via the Owner Dashboard.
- Upload the real thali JPEGs (`thali-veg.jpg`, `thali-egg.jpg`, `thali-chicken.jpg`, `thali-mutton.jpg`) to production `thali-images` and update `public.thalis.image_path`.
- Add `images/hero-spread.jpg` (optional representative hero photo) and `images/about-meal.jpg` (when a real kitchen/shop photo is available).
- Complete the production deployment and cutover checklist in [supabase/README.md](supabase/README.md).

## Author

Himanshu Singh

GitHub: https://github.com/himans2204
