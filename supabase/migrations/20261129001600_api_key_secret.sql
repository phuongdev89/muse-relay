-- Store the relay API key secret in plaintext alongside the auth hash.
-- Owner call (29/11): the dashboard is Supabase-login-only and RLS already
-- scopes this table to the owner, so hash-only storage protected the key
-- from nobody who matters — and made it un-viewable after creation. The
-- hash stays: requireApiKey still looks keys up by SHA-256 equality.
alter table public.relay_api_keys
  add column if not exists key_secret text;
