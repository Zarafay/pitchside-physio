-- Minimal self-directed receipt: no conversation IDs, names or message content.
create table private.conversation_access_changes (
 id uuid primary key default gen_random_uuid(),
 organisation_id uuid not null references public.organisations(id) on delete cascade,
 user_id uuid not null references public.profiles(id) on delete cascade,
 actor_id uuid references public.profiles(id) on delete set null,
 gained integer not null check(gained>=0),
 lost integer not null check(lost>=0),
 created_at timestamptz not null default clock_timestamp(),
 check(gained+lost>0)
);
alter table private.conversation_access_changes enable row level security;
create policy conversation_access_change_runtime on private.conversation_access_changes
 to pitchside_api using(true) with check(true);
revoke all on private.conversation_access_changes from public,anon,authenticated;
grant select,insert on private.conversation_access_changes to pitchside_api;
create index conversation_access_change_user on private.conversation_access_changes(user_id,created_at);
