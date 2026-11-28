-- v10 (API v1 gateway): API keys + usage metering for the OpenAI-compatible
-- /v1 surface served by server/ (see server/src/gateway.ts). Key secrets are
-- stored only as SHA-256 in key_hash; the plaintext `sk-relay-...` value is
-- shown exactly once at creation. The gateway authenticates and writes usage
-- rows with the service role (bypasses RLS) and attributes every request to
-- key.owner_id; /api/keys CRUD runs with the owner's JWT, so the policies
-- below govern the dashboard directly. relay_api_usage gets owner SELECT only
-- — no insert/update policy for authenticated clients, because writes happen
-- exclusively through the server's service role.

create table if not exists public.relay_api_keys (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 64),
  prefix text not null check (char_length(prefix) between 1 and 64),
  key_hash text not null unique check (key_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz,
  last_used_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists relay_api_keys_owner_idx
  on public.relay_api_keys (owner_id, created_at);

create table if not exists public.relay_api_usage (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users (id) on delete cascade,
  key_id uuid references public.relay_api_keys (id) on delete set null,
  endpoint text not null,
  model text,
  status integer not null,
  latency_ms integer not null default 0,
  prompt_tokens integer,
  completion_tokens integer,
  error text,
  created_at timestamptz not null default now()
);

create index if not exists relay_api_usage_owner_idx
  on public.relay_api_usage (owner_id, created_at desc);

create index if not exists relay_api_usage_key_idx
  on public.relay_api_usage (key_id);

alter table public.relay_api_keys enable row level security;
alter table public.relay_api_usage enable row level security;

drop policy if exists "api keys owner full control" on public.relay_api_keys;
create policy "api keys owner full control" on public.relay_api_keys
  for all using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

drop policy if exists "api usage owner select" on public.relay_api_usage;
create policy "api usage owner select" on public.relay_api_usage
  for select to authenticated
  using (owner_id = (select auth.uid()));
