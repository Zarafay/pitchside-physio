create table private.fixture_reopen_commands (
 job_id uuid not null references public.jobs(id) on delete cascade,
 from_version integer not null check(from_version>0),
 to_version integer not null check(to_version=from_version+1),
 actor_id uuid not null references public.profiles(id),
 created_at timestamptz not null default clock_timestamp(),
 primary key(job_id,from_version)
);
alter table private.fixture_reopen_commands enable row level security;
create policy fixture_reopen_runtime on private.fixture_reopen_commands to pitchside_api using(true) with check(true);
revoke all on private.fixture_reopen_commands from public,anon,authenticated;
grant select,insert on private.fixture_reopen_commands to pitchside_api;
