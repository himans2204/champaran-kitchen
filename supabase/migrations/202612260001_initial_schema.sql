-- ============================================================================
-- Champaran Kitchen — Migration 001: Core Schema, Constraints, Triggers & Seed
-- Target: PostgreSQL 15+ (Supabase)
-- Notes:
--   - Mirrors the exact Champaran Kitchen business rules from js/store.js.
--   - Seeds structure-only blank defaults (NO fake prices, dishes, or hours).
--   - Enforces non-overlapping Lunch/Dinner schedules and Veg content scoping.
-- ============================================================================

create extension if not exists pgcrypto;

-- Shared updated_at trigger helper
create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- ----------------------------------------------------------------------------
-- 1. Permanent Thali Categories (single shared price across Lunch & Dinner)
-- ----------------------------------------------------------------------------
create table if not exists public.thalis (
  id text primary key
    check (id in ('veg-thali', 'egg-thali', 'chicken-thali', 'mutton-thali')),
  category text not null
    check (category in ('veg', 'egg', 'chicken', 'mutton')),
  name text not null
    check (char_length(btrim(name)) >= 2 and char_length(name) <= 80),
  description text not null default ''
    check (char_length(description) <= 400),
  has_separate_service_contents boolean not null default false,
  price_inr numeric(10, 2)
    check (price_inr is null or price_inr >= 0),
  image_path text
    check (image_path is null or char_length(btrim(image_path)) > 0),
  image_placeholder_path text not null,
  sort_order smallint not null unique check (sort_order > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

drop trigger if exists trg_thalis_updated_at on public.thalis;
create trigger trg_thalis_updated_at
  before update on public.thalis
  for each row execute function public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 2. Editable Thali Food Contents (no hardcoded menu composition)
--    - Veg Thali (has_separate_service_contents = true): 'lunch' | 'dinner'
--    - Egg / Chicken / Mutton (false): 'shared' only
-- ----------------------------------------------------------------------------
create table if not exists public.thali_contents (
  id uuid primary key default gen_random_uuid(),
  thali_id text not null references public.thalis(id) on delete cascade,
  service_scope text not null
    check (service_scope in ('shared', 'lunch', 'dinner')),
  item_name text not null
    check (char_length(btrim(item_name)) >= 1 and char_length(item_name) <= 120),
  sort_order smallint not null default 1 check (sort_order >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_thali_contents_lookup
  on public.thali_contents (thali_id, service_scope, sort_order, created_at);

drop trigger if exists trg_thali_contents_updated_at on public.thali_contents;
create trigger trg_thali_contents_updated_at
  before update on public.thali_contents
  for each row execute function public.set_updated_at();

create or replace function public.enforce_thali_content_scope()
returns trigger
language plpgsql
as $$
declare
  v_separate boolean;
begin
  select has_separate_service_contents
    into v_separate
    from public.thalis
   where id = new.thali_id;

  if not found then
    raise exception 'Unknown thali_id: %', new.thali_id;
  end if;

  if v_separate and new.service_scope not in ('lunch', 'dinner') then
    raise exception '% requires service_scope to be lunch or dinner (got %).',
      new.thali_id, new.service_scope;
  end if;

  if not v_separate and new.service_scope <> 'shared' then
    raise exception '% requires service_scope to be shared (got %).',
      new.thali_id, new.service_scope;
  end if;

  new.item_name := btrim(new.item_name);
  return new;
end;
$$;

drop trigger if exists trg_thali_contents_scope on public.thali_contents;
create trigger trg_thali_contents_scope
  before insert or update on public.thali_contents
  for each row execute function public.enforce_thali_content_scope();

-- ----------------------------------------------------------------------------
-- 3. Daily Service Schedules (Lunch & Dinner in Asia/Kolkata, non-overlapping)
-- ----------------------------------------------------------------------------
create table if not exists public.service_schedules (
  service_id text primary key
    check (service_id in ('lunch', 'dinner')),
  label text not null,
  enabled boolean not null default false,
  manual_status text not null default 'auto'
    check (manual_status in ('auto', 'closed')),
  open_time time without time zone,
  close_time time without time zone,
  timezone text not null default 'Asia/Kolkata'
    check (timezone = 'Asia/Kolkata'),
  updated_at timestamptz not null default now(),
  constraint chk_schedule_times_when_enabled check (
    not enabled
    or (open_time is not null and close_time is not null and close_time > open_time)
  ),
  constraint chk_schedule_times_order check (
    open_time is null or close_time is null or close_time > open_time
  )
);

drop trigger if exists trg_service_schedules_updated_at on public.service_schedules;
create trigger trg_service_schedules_updated_at
  before update on public.service_schedules
  for each row execute function public.set_updated_at();

-- Reject overlapping half-open windows [open_time, close_time)
-- Adjacent boundaries (e.g., 11:00–15:00 and 15:00–22:00) are permitted.
create or replace function public.enforce_no_schedule_overlap()
returns trigger
language plpgsql
as $$
declare
  v_other record;
begin
  if not new.enabled then
    return new;
  end if;

  -- Serialize concurrent schedule edits
  perform pg_advisory_xact_lock(hashtext('champaran_service_schedules_lock'));

  select *
    into v_other
    from public.service_schedules
   where service_id <> new.service_id
     and enabled = true
     and open_time is not null
     and close_time is not null
   for share;

  if found then
    if new.open_time < v_other.close_time and v_other.open_time < new.close_time then
      raise exception
        'Schedule overlap: % (%–%) overlaps with % (%–%).',
        new.label,
        to_char(new.open_time, 'HH24:MI'),
        to_char(new.close_time, 'HH24:MI'),
        v_other.label,
        to_char(v_other.open_time, 'HH24:MI'),
        to_char(v_other.close_time, 'HH24:MI');
    end if;
  end if;

  return new;
end;
$$;

drop trigger if exists trg_service_schedules_no_overlap on public.service_schedules;
create trigger trg_service_schedules_no_overlap
  before insert or update on public.service_schedules
  for each row execute function public.enforce_no_schedule_overlap();

-- ----------------------------------------------------------------------------
-- 4. Independent Lunch & Dinner Availability (4 thalis x 2 services = 8 rows)
-- ----------------------------------------------------------------------------
create table if not exists public.thali_availability (
  thali_id text not null references public.thalis(id) on delete cascade,
  service_id text not null references public.service_schedules(service_id) on delete cascade,
  status text not null default 'available'
    check (status in ('available', 'sold_out')),
  updated_at timestamptz not null default now(),
  primary key (thali_id, service_id)
);

drop trigger if exists trg_thali_availability_updated_at on public.thali_availability;
create trigger trg_thali_availability_updated_at
  before update on public.thali_availability
  for each row execute function public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 5. Owner / Staff Authorization Mapping (linked to Supabase auth.users)
-- ----------------------------------------------------------------------------
create table if not exists public.owner_users (
  user_id uuid primary key references auth.users(id) on delete cascade,
  role text not null default 'owner'
    check (role in ('owner', 'staff')),
  display_name text not null default ''
    check (char_length(display_name) <= 100),
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);

-- ----------------------------------------------------------------------------
-- 6. Customer Orders (separate payment_preference vs payment_status)
-- ----------------------------------------------------------------------------
create table if not exists public.orders (
  id uuid primary key default gen_random_uuid(),
  order_reference text not null unique,
  service_id text not null references public.service_schedules(service_id),
  order_status text not null default 'pending'
    check (order_status in ('pending', 'confirmed', 'preparing', 'ready', 'completed', 'cancelled')),
  customer_name text not null
    check (char_length(btrim(customer_name)) >= 2 and char_length(customer_name) <= 120),
  customer_mobile text not null
    check (customer_mobile ~ '^[6-9][0-9]{9}$'),
  order_type text not null
    check (order_type in ('delivery', 'pickup')),
  delivery_address text,
  special_instructions text not null default ''
    check (char_length(special_instructions) <= 500),
  payment_preference text not null
    check (payment_preference in ('upi', 'cod')),
  payment_status text not null default 'unpaid'
    check (payment_status in ('unpaid', 'pending_verification', 'paid', 'refunded')),
  subtotal_inr numeric(10, 2) not null check (subtotal_inr >= 0),
  delivery_charge_inr numeric(10, 2) not null default 0.00
    check (delivery_charge_inr = 0.00),
  total_inr numeric(10, 2) not null
    check (total_inr >= 0 and total_inr = subtotal_inr + delivery_charge_inr),
  timezone text not null default 'Asia/Kolkata'
    check (timezone = 'Asia/Kolkata'),
  placed_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint chk_delivery_address_by_type check (
    (order_type = 'delivery' and delivery_address is not null and char_length(btrim(delivery_address)) >= 10)
    or (order_type = 'pickup' and delivery_address is null)
  )
);

create index if not exists idx_orders_placed_at
  on public.orders (placed_at desc);

create index if not exists idx_orders_service_status
  on public.orders (service_id, order_status, placed_at desc);

drop trigger if exists trg_orders_updated_at on public.orders;
create trigger trg_orders_updated_at
  before update on public.orders
  for each row execute function public.set_updated_at();

-- Prevent mutation of historical financial / customer / reference fields
create or replace function public.enforce_orders_immutable_fields()
returns trigger
language plpgsql
as $$
begin
  if new.id is distinct from old.id
    or new.order_reference is distinct from old.order_reference
    or new.service_id is distinct from old.service_id
    or new.customer_name is distinct from old.customer_name
    or new.customer_mobile is distinct from old.customer_mobile
    or new.order_type is distinct from old.order_type
    or new.delivery_address is distinct from old.delivery_address
    or new.special_instructions is distinct from old.special_instructions
    or new.payment_preference is distinct from old.payment_preference
    or new.subtotal_inr is distinct from old.subtotal_inr
    or new.delivery_charge_inr is distinct from old.delivery_charge_inr
    or new.total_inr is distinct from old.total_inr
    or new.timezone is distinct from old.timezone
    or new.placed_at is distinct from old.placed_at
  then
    raise exception 'Historical order fields are immutable; only order_status and payment_status may be updated.';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_orders_immutable on public.orders;
create trigger trg_orders_immutable
  before update on public.orders
  for each row execute function public.enforce_orders_immutable_fields();

-- ----------------------------------------------------------------------------
-- 7. Order Items (immutable historical snapshots)
-- ----------------------------------------------------------------------------
create table if not exists public.order_items (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders(id) on delete cascade,
  thali_id text references public.thalis(id) on delete set null,
  thali_name_snapshot text not null,
  category_snapshot text not null
    check (category_snapshot in ('veg', 'egg', 'chicken', 'mutton')),
  unit_price_snapshot numeric(10, 2) not null check (unit_price_snapshot >= 0),
  quantity smallint not null check (quantity between 1 and 25),
  line_total_snapshot numeric(10, 2) not null
    check (line_total_snapshot = round(unit_price_snapshot * quantity, 2)),
  contents_snapshot jsonb not null default '[]'::jsonb
    check (jsonb_typeof(contents_snapshot) = 'array')
);

create index if not exists idx_order_items_order_id
  on public.order_items (order_id);

-- ----------------------------------------------------------------------------
-- 8. Structure-only Seed Data (blank prices, blank contents, disabled hours)
-- ----------------------------------------------------------------------------
insert into public.thalis (
  id, category, name, description, has_separate_service_contents,
  price_inr, image_path, image_placeholder_path, sort_order
)
values
  ('veg-thali',     'veg',     'Veg Thali',     '', true,  null, null, 'images/thali-veg.jpg',     1),
  ('egg-thali',     'egg',     'Egg Thali',     '', false, null, null, 'images/thali-egg.jpg',     2),
  ('chicken-thali', 'chicken', 'Chicken Thali', '', false, null, null, 'images/thali-chicken.jpg', 3),
  ('mutton-thali',  'mutton',  'Mutton Thali',  '', false, null, null, 'images/thali-mutton.jpg',  4)
on conflict (id) do nothing;

insert into public.service_schedules (
  service_id, label, enabled, manual_status, open_time, close_time, timezone
)
values
  ('lunch',  'Lunch',  false, 'auto', null, null, 'Asia/Kolkata'),
  ('dinner', 'Dinner', false, 'auto', null, null, 'Asia/Kolkata')
on conflict (service_id) do nothing;

insert into public.thali_availability (thali_id, service_id, status)
select t.id, s.service_id, 'available'
  from public.thalis t
 cross join public.service_schedules s
on conflict (thali_id, service_id) do nothing;
