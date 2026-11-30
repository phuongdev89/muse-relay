-- v13 (Relay maintenance patches):
-- Per-muse patch_token_hash on relay_muses (separation of privilege from
-- token_hash), signed Ed25519 patch manifests with explicit direction
-- ('upgrade' | 'downgrade' | 'rollback'), and private bucket 'relay-patches'.

alter table public.relay_muses
  add column if not exists patch_token_hash text;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'relay_muses_patch_token_hash_check'
      and conrelid = 'public.relay_muses'::regclass
  ) then
    alter table public.relay_muses
      add constraint relay_muses_patch_token_hash_check
      check (patch_token_hash is null or patch_token_hash ~ '^[0-9a-f]{64}$');
  end if;
end
$$;

create unique index if not exists relay_muses_patch_token_hash_key
  on public.relay_muses (patch_token_hash)
  where patch_token_hash is not null;

create table if not exists public.relay_patches (
  id uuid primary key,
  owner_id uuid not null references auth.users (id) on delete cascade,
  recipient text not null,
  version_seq bigint not null check (version_seq >= 1),
  semver text not null,
  direction text not null check (direction in ('upgrade', 'downgrade', 'rollback')),
  target_patch_seq bigint check (target_patch_seq is null or target_patch_seq >= 0),
  target_semver text,
  manifest jsonb not null,
  signature text not null,
  artifact_path text,
  artifact_sha256 text,
  status text not null default 'pending'
    check (status in ('pending', 'processing', 'applied', 'failed')),
  nonce text not null unique,
  expires_at timestamptz not null,
  claim_id uuid,
  claim_expires_at timestamptz,
  claimed_at timestamptz,
  completed_at timestamptz,
  attempts integer not null default 0,
  created_at timestamptz not null default now(),
  unique (recipient, version_seq)
);

create table if not exists public.relay_patch_results (
  id uuid primary key default gen_random_uuid(),
  patch_id uuid not null unique references public.relay_patches (id) on delete cascade,
  owner_id uuid not null references auth.users (id) on delete cascade,
  status text not null check (status in ('applied', 'failed')),
  result jsonb not null default '{}'::jsonb,
  error text,
  created_at timestamptz not null default now()
);

create index if not exists relay_patches_pending_idx
  on public.relay_patches (recipient, status, version_seq)
  where status in ('pending', 'processing');

create index if not exists relay_patches_owner_idx
  on public.relay_patches (owner_id, created_at desc);

alter table public.relay_patches enable row level security;
alter table public.relay_patch_results enable row level security;

revoke all on public.relay_patches from anon, authenticated;
revoke all on public.relay_patch_results from anon, authenticated;
grant select, delete on public.relay_patches to authenticated;
grant select, delete on public.relay_patch_results to authenticated;

drop policy if exists "relay_patches_select_own" on public.relay_patches;
create policy "relay_patches_select_own"
  on public.relay_patches
  for select
  to authenticated
  using ((select auth.uid()) = owner_id);

drop policy if exists "relay_patches_delete_own" on public.relay_patches;
create policy "relay_patches_delete_own"
  on public.relay_patches
  for delete
  to authenticated
  using ((select auth.uid()) = owner_id);

drop policy if exists "relay_patch_results_select_own" on public.relay_patch_results;
create policy "relay_patch_results_select_own"
  on public.relay_patch_results
  for select
  to authenticated
  using ((select auth.uid()) = owner_id);

drop policy if exists "relay_patch_results_delete_own" on public.relay_patch_results;
create policy "relay_patch_results_delete_own"
  on public.relay_patch_results
  for delete
  to authenticated
  using ((select auth.uid()) = owner_id);

-- No insert/update policies for authenticated users on purpose:
-- writes happen only through Edge Functions after JWT/Ed25519/x-patch-token checks.

insert into storage.buckets (id, name, public)
values ('relay-patches', 'relay-patches', false)
on conflict (id) do nothing;

drop policy if exists "relay_patches_storage_select_own" on storage.objects;
create policy "relay_patches_storage_select_own"
  on storage.objects
  for select
  to authenticated
  using (
    bucket_id = 'relay-patches'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

drop policy if exists "relay_patches_storage_insert_own" on storage.objects;
create policy "relay_patches_storage_insert_own"
  on storage.objects
  for insert
  to authenticated
  with check (
    bucket_id = 'relay-patches'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

drop policy if exists "relay_patches_storage_update_own" on storage.objects;
create policy "relay_patches_storage_update_own"
  on storage.objects
  for update
  to authenticated
  using (
    bucket_id = 'relay-patches'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  )
  with check (
    bucket_id = 'relay-patches'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

drop policy if exists "relay_patches_storage_delete_own" on storage.objects;
create policy "relay_patches_storage_delete_own"
  on storage.objects
  for delete
  to authenticated
  using (
    bucket_id = 'relay-patches'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );
