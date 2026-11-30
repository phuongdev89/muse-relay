-- v14 (Fleet-wide sequential patch migrations):
-- Global owner-scoped migration log (`relay_migrations`) so every prompt-based
-- upgrade/downgrade/rollback is stored permanently and dispatched sequentially
-- (1 -> 2 -> 3...) to every Muse, including slower or newly onboarded Muses.

create table if not exists public.relay_migrations (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users (id) on delete cascade,
  seq bigint not null check (seq >= 1),
  semver text not null,
  direction text not null check (direction in ('upgrade', 'downgrade', 'rollback')),
  target_migration_seq bigint check (target_migration_seq is null or target_migration_seq >= 0),
  target_semver text,
  prompt text not null check (char_length(prompt) between 1 and 20000),
  notes text,
  created_at timestamptz not null default now(),
  unique (owner_id, seq)
);

create index if not exists relay_migrations_owner_seq_idx
  on public.relay_migrations (owner_id, seq asc);

alter table public.relay_migrations enable row level security;

revoke all on public.relay_migrations from anon, authenticated;
grant select, insert, delete on public.relay_migrations to authenticated;

drop policy if exists "relay_migrations_select_own" on public.relay_migrations;
create policy "relay_migrations_select_own"
  on public.relay_migrations
  for select
  to authenticated
  using ((select auth.uid()) = owner_id);

drop policy if exists "relay_migrations_insert_own" on public.relay_migrations;
create policy "relay_migrations_insert_own"
  on public.relay_migrations
  for insert
  to authenticated
  with check ((select auth.uid()) = owner_id);

drop policy if exists "relay_migrations_delete_own" on public.relay_migrations;
create policy "relay_migrations_delete_own"
  on public.relay_migrations
  for delete
  to authenticated
  using ((select auth.uid()) = owner_id);

-- Link per-muse relay_patches rows back to their source migration step.
alter table public.relay_patches
  add column if not exists migration_id uuid references public.relay_migrations (id) on delete set null,
  add column if not exists migration_seq bigint check (migration_seq is null or migration_seq >= 1);

create unique index if not exists relay_patches_active_migration_idx
  on public.relay_patches (recipient, migration_id)
  where migration_id is not null and status in ('pending', 'processing', 'applied');

create index if not exists relay_patches_migration_order_idx
  on public.relay_patches (recipient, status, migration_seq asc nulls last, version_seq asc);
