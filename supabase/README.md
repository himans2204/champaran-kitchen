# Champaran Kitchen — Supabase Backend Foundation

This folder contains the versioned PostgreSQL migrations for **Milestone 2 (Phases 2A & 2B)**. The existing static frontend has **not** been switched over yet and continues to run safely on `localStorage`.

## Migration files (apply in order)

1. `migrations/202612260001_initial_schema.sql` — Tables (`thalis`, `thali_contents`, `service_schedules`, `thali_availability`, `owner_users`, `orders`, `order_items`), constraints, triggers (Veg scope check, non-overlapping Lunch/Dinner schedules, immutable historical order fields), and structure-only blank seed rows (no invented prices, dishes, or hours).
2. `migrations/202612260002_rls_and_storage.sql` — Enables RLS on all tables (default deny), restricts writes and customer order reads strictly to active owners (`public.is_active_owner()`), and configures the `thali-images` Storage bucket (public read, owner-only upload/update/delete, 2 MB limit).
3. `migrations/202612260003_rpc_functions.sql` — Server-side RPCs:
   - `public.get_public_menu_snapshot()` — Returns authoritative `Asia/Kolkata` server time, active service status, schedules, and all four thalis (Veg Thali returns only the active service's items when open).
   - `public.place_order(...)` — Atomic checkout validating customer details, Indian mobile number, delivery address rules, IST service window, overlap safety, availability, and server-side pricing with free delivery (`₹0`) and immutable order-item snapshots.

## Setup steps in Supabase

1. Create a new Supabase project in the **ap-south-1 (Mumbai)** region for lowest latency to Pune.
2. In **Authentication → Sign In / Providers → Email**, disable public sign-ups (**Allow new users to sign up** = OFF).
3. Apply the three migration files in order (via **Supabase CLI**: `supabase db push`, or by pasting each file into the **SQL Editor** in order).
4. Create the owner account in **Authentication → Users → Add User** (with email + strong password).
5. Grant that user owner access in SQL Editor (replace `<USER_UUID>` with the created user's UUID):

   ```sql
   insert into public.owner_users (user_id, role, display_name, is_active)
   values ('<USER_UUID>', 'owner', 'Champaran Kitchen Owner', true);
   ```

6. Verify RLS: confirm an anonymous request cannot `SELECT` from `public.orders` or `public.order_items`, and cannot `UPDATE` `public.thalis`.

## Important security notes

- Never commit your Supabase `service_role` key or database password to this repository.
- Only the public **Project URL** and public **publishable / anon key** will be placed in frontend config during **Phase 2C**.
- `payment_preference` (`upi` / `cod`) is stored separately from `payment_status` (`unpaid` / `pending_verification` / `paid` / `refunded`) — selecting UPI never marks an order as paid.
