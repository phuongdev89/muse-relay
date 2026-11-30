-- v11: allow machine control action 'command' on relay_messages (e.g. /usage)
-- so control commands stay separate from chat/image/video timelines.

alter table public.relay_messages
  drop constraint if exists relay_messages_action_check;

alter table public.relay_messages
  add constraint relay_messages_action_check
  check (action in ('chat', 'image', 'video', 'command'));
