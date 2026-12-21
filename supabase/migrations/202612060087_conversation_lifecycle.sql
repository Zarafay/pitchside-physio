alter table public.conversations
 add column state text not null default 'open' check(state in('open','closed')),
 add column lifecycle_version integer not null default 1 check(lifecycle_version>0),
 add column closed_at timestamptz,
 add constraint conversation_closed_time check((state='closed')=(closed_at is not null));
create table private.conversation_transitions (
 conversation_id uuid not null references public.conversations(id) on delete cascade,
 from_version integer not null check(from_version>0),
 to_version integer not null check(to_version=from_version+1),
 action text not null check(action in('close','reopen')),
 actor_id uuid not null references public.profiles(id),
 policy_version text not null,
 created_at timestamptz not null default clock_timestamp(),
 primary key(conversation_id,from_version),
 unique(conversation_id,to_version)
);
alter table private.conversation_transitions enable row level security;
create policy conversation_transition_runtime on private.conversation_transitions to pitchside_api using(true) with check(true);
revoke all on private.conversation_transitions from public,anon,authenticated;
grant select,insert on private.conversation_transitions to pitchside_api;

-- Database boundary also protects direct runtime writes and moderation races.
create function private.guard_open_conversation() returns trigger
language plpgsql security definer set search_path='' as $$
declare current_state text;
begin
 if TG_OP='INSERT' or (new.status='released' and old.status is distinct from 'released') then
  select state into current_state from public.conversations where id=new.conversation_id for share;
  if current_state is distinct from 'open' then
   raise exception 'Conversation is closed. Reopen it before sending or releasing a message.' using errcode='40001';
  end if;
 end if;
 return new;
end $$;
revoke all on function private.guard_open_conversation() from public,anon,authenticated;
create trigger open_conversation_message before insert or update of status on public.messages
 for each row execute function private.guard_open_conversation();
