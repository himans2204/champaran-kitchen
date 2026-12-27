-- ============================================================================
-- Champaran Kitchen — Migration 002: Row Level Security (RLS) & Storage
-- Target: PostgreSQL 15+ (Supabase)
-- Security Model:
--   - Default deny on every table.
--   - Public (anon) can read catalog/schedule tables only.
--   - Customer PII (orders, order_items) is NEVER directly readable by anon.
--   - Only active authenticated owners (public.owner_users) can mutate menu,
--     schedules, availability, images, and order/payment statuses.
-- ============================================================================

create or replace function public.is_active_owner()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1
      from public.owner_users
     where user_id = auth.uid()
       and role = 'owner'
       and is_active = true
  );
$$;

revoke all on function public.is_active_owner() from public;
grant execute on function public.is_active_owner() to authenticated;

-- Enable RLS on all application tables
alter table public.thalis             enable row level security;
alter table public.thali_contents     enable row level security;
alter table public.service_schedules  enable row level security;
alter table public.thali_availability enable row level security;
alter table public.owner_users        enable row level security;
alter table public.orders             enable row level security;
alter table public.order_items        enable row level security;

-- Lock down baseline SQL privileges explicitly
revoke all on public.thalis,
              public.thali_contents,
              public.service_schedules,
              public.thali_availability,
              public.owner_users,
              public.orders,
              public.order_items
  from anon, authenticated;

-- Minimal grants (RLS further filters every row/operation)
grant select on public.thalis,
                public.thali_contents,
                public.service_schedules,
                public.thali_availability
  to anon, authenticated;

grant update (name, description, price_inr, image_path) on public.thalis to authenticated;
grant insert, update, delete on public.thali_contents to authenticated;
grant update (enabled, manual_status, open_time, close_time) on public.service_schedules to authenticated;
grant update (status) on public.thali_availability to authenticated;

grant select on public.owner_users to authenticated;
grant select on public.orders, public.order_items to authenticated;
grant update (order_status, payment_status) on public.orders to authenticated;

-- ----------------------------------------------------------------------------
-- Catalog & schedule policies
-- ----------------------------------------------------------------------------
drop policy if exists thalis_public_read on public.thalis;
create policy thalis_public_read
  on public.thalis for select
  to anon, authenticated
  using (true);

drop policy if exists thalis_owner_update on public.thalis;
create policy thalis_owner_update
  on public.thalis for update
  to authenticated
  using (public.is_active_owner())
  with check (public.is_active_owner());

drop policy if exists thali_contents_public_read on public.thali_contents;
create policy thali_contents_public_read
  on public.thali_contents for select
  to anon, authenticated
  using (true);

drop policy if exists thali_contents_owner_insert on public.thali_contents;
create policy thali_contents_owner_insert
  on public.thali_contents for insert
  to authenticated
  with check (public.is_active_owner());

drop policy if exists thali_contents_owner_update on public.thali_contents;
create policy thali_contents_owner_update
  on public.thali_contents for update
  to authenticated
  using (public.is_active_owner())
  with check (public.is_active_owner());

drop policy if exists thali_contents_owner_delete on public.thali_contents;
create policy thali_contents_owner_delete
  on public.thali_contents for delete
  to authenticated
  using (public.is_active_owner());

drop policy if exists service_schedules_public_read on public.service_schedules;
create policy service_schedules_public_read
  on public.service_schedules for select
  to anon, authenticated
  using (true);

drop policy if exists service_schedules_owner_update on public.service_schedules;
create policy service_schedules_owner_update
  on public.service_schedules for update
  to authenticated
  using (public.is_active_owner())
  with check (public.is_active_owner());

drop policy if exists thali_availability_public_read on public.thali_availability;
create policy thali_availability_public_read
  on public.thali_availability for select
  to anon, authenticated
  using (true);

drop policy if exists thali_availability_owner_update on public.thali_availability;
create policy thali_availability_owner_update
  on public.thali_availability for update
  to authenticated
  using (public.is_active_owner())
  with check (public.is_active_owner());

-- ----------------------------------------------------------------------------
-- owner_users policies (authenticated users can check only their own row)
-- ----------------------------------------------------------------------------
drop policy if exists owner_users_read_self on public.owner_users;
create policy owner_users_read_self
  on public.owner_users for select
  to authenticated
  using (user_id = auth.uid());

-- ----------------------------------------------------------------------------
-- orders & order_items policies
-- Note: anon has ZERO direct SELECT/INSERT/UPDATE/DELETE policies.
-- Orders are inserted exclusively via public.place_order() RPC.
-- ----------------------------------------------------------------------------
drop policy if exists orders_owner_select on public.orders;
create policy orders_owner_select
  on public.orders for select
  to authenticated
  using (public.is_active_owner());

drop policy if exists orders_owner_update on public.orders;
create policy orders_owner_update
  on public.orders for update
  to authenticated
  using (public.is_active_owner())
  with check (public.is_active_owner());

drop policy if exists order_items_owner_select on public.order_items;
create policy order_items_owner_select
  on public.order_items for select
  to authenticated
  using (public.is_active_owner());

-- ----------------------------------------------------------------------------
-- Supabase Storage bucket: thali-images
-- Public read for menu display; owner-only upload/update/delete.
-- ----------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'thali-images',
  'thali-images',
  true,
  2097152, -- 2 MB
  array['image/jpeg', 'image/png', 'image/webp']
)
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists thali_images_public_read on storage.objects;
create policy thali_images_public_read
  on storage.objects for select
  to anon, authenticated
  using (bucket_id = 'thali-images');

drop policy if exists thali_images_owner_insert on storage.objects;
create policy thali_images_owner_insert
  on storage.objects for insert
  to authenticated
  with check (bucket_id = 'thali-images' and public.is_active_owner());

drop policy if exists thali_images_owner_update on storage.objects;
create policy thali_images_owner_update
  on storage.objects for update
  to authenticated
  using (bucket_id = 'thali-images' and public.is_active_owner())
  with check (bucket_id = 'thali-images' and public.is_active_owner());

drop policy if exists thali_images_owner_delete on storage.objects;
create policy thali_images_owner_delete
  on storage.objects for delete
  to authenticated
  using (bucket_id = 'thali-images' and public.is_active_owner());
