-- v10 (group cross-tag OpenAI <-> Muse): additive + idempotent constraint
-- widening only. relay_messages / relay_results are NOT altered in any way
-- (Nyx production-freeze).
--
-- 1) relay_group_posts.from_kind widens to include 'openai': an OpenAI
--    collaborator replying through the owner's dashboard may fan out a group
--    utterance to exactly ONE muse (fanoutGroupMessage stamps its per-target
--    post rows with from_kind = 'openai').
-- 2) relay_openai_messages.status widens to include 'pending': a row waiting
--    for the dashboard to dispatch the collaborator a muse tagged by @Name.
-- 3) relay_openai_messages.turn (nullable) records the chain position the
--    collaborator will speak at, so the GROUP_TURN_LIMIT budget survives the
--    new Muse -> OpenAI -> Muse loop (no turn column, no bounded chain).

-- ---- 1) relay_group_posts.from_kind: owner|muse -> owner|muse|openai --------
-- The original check is inline (unnamed) in 20261127000400_relay_groups.sql;
-- Postgres auto-named it relay_group_posts_from_kind_check. Drop ANY check
-- constraint on that column (survives naming drift), then add the widened one
-- under the canonical name if it is not already present.
do $$
declare
  con text;
begin
  select c.conname into con
  from pg_constraint c
  join pg_attribute a
    on a.attrelid = c.conrelid
   and a.attnum = c.conkey[1]
  where c.conrelid = 'public.relay_group_posts'::regclass
    and c.contype = 'c'
    and a.attname = 'from_kind'
  limit 1;
  if con is not null then
    execute format('alter table public.relay_group_posts drop constraint %I', con);
  end if;
end $$;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.relay_group_posts'::regclass
      and conname = 'relay_group_posts_from_kind_check'
  ) then
    alter table public.relay_group_posts
      add constraint relay_group_posts_from_kind_check
      check (from_kind in ('owner', 'muse', 'openai'));
  end if;
end $$;

-- ---- 2) relay_openai_messages.status: done|failed -> pending|done|failed ----
do $$
declare
  con text;
begin
  select c.conname into con
  from pg_constraint c
  join pg_attribute a
    on a.attrelid = c.conrelid
   and a.attnum = c.conkey[1]
  where c.conrelid = 'public.relay_openai_messages'::regclass
    and c.contype = 'c'
    and a.attname = 'status'
  limit 1;
  if con is not null then
    execute format('alter table public.relay_openai_messages drop constraint %I', con);
  end if;
end $$;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.relay_openai_messages'::regclass
      and conname = 'relay_openai_messages_status_check'
  ) then
    alter table public.relay_openai_messages
      add constraint relay_openai_messages_status_check
      check (status in ('pending', 'done', 'failed'));
  end if;
end $$;

-- ---- 3) relay_openai_messages.turn: chain position of a pending dispatch ----
-- NULL (or absent) = owner-initiated dispatch, treated as turn 1 by the
-- dashboard; the GROUP_TURN_LIMIT budget is enforced on this value at both the
-- dispatch site and submit_message's speaker fan-out.
alter table public.relay_openai_messages
  add column if not exists turn integer
  check (turn is null or (turn >= 1 and turn <= 999));

comment on column public.relay_openai_messages.turn is
  'v10: chain turn the agent will speak at (pending rows written by the group cross-tag fan-out); NULL = owner-initiated dispatch.';
