-- v12 (muse relay version & feature tracking on relay_muses):
-- Additive columns only — populated best-effort from claim_message heartbeat
-- headers (X-Relay-Version / X-Patch-Seq) and action='command' version replies.

alter table public.relay_muses
  add column if not exists relay_version text,
  add column if not exists patch_seq integer,
  add column if not exists relay_features jsonb,
  add column if not exists relay_code_sha256 text,
  add column if not exists version_checked_at timestamptz;
