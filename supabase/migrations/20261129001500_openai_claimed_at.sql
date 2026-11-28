-- v10 cross-tag fix (review blocker #1): atomic dispatch claim for pending
-- relay_openai_messages rows. The dashboard claims a row by stamping
-- claimed_at before calling the upstream /chat/completions — PostgREST
-- re-evaluates the WHERE under the row lock, so exactly one racing tab
-- (or reload) wins and duplicate dispatches are impossible. A 5-minute
-- stale window lets a dead tab's claim be reclaimed.
alter table relay_openai_messages
  add column if not exists claimed_at timestamptz;
