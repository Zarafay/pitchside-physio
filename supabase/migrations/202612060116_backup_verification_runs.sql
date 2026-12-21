-- A run's start revision orders results independently of completion order.
create table private.backup_verification_runs (
 id uuid primary key default gen_random_uuid(),
 scope text not null check(scope ~ '^[a-z0-9][a-z0-9:_-]{0,99}$'),
 revision bigint not null unique default nextval('private.operational_observation_revision'),
 status text not null default 'running' check(status in('running','passed','failed')),
 phase text not null default 'snapshot' check(phase in('snapshot','dump','restore','compare','cleanup')),
 error_code text check(error_code in('check_failed','interrupted')),
 started_at timestamptz not null default clock_timestamp(),
 -- Provisional local check deadline. This is not a production recovery SLA.
 deadline_at timestamptz not null default clock_timestamp()+interval '30 minutes',
 completed_at timestamptz,
 check((status='running')=(completed_at is null)),
 check((status='failed')=(error_code is not null)),
 check(status<>'passed' or phase='cleanup')
);
create index backup_verification_scope on private.backup_verification_runs(scope,revision desc);
create index backup_verification_overdue on private.backup_verification_runs(deadline_at,id) where status='running';
alter table private.backup_verification_runs enable row level security;
create policy backup_verification_runtime on private.backup_verification_runs to pitchside_api using(true) with check(true);
revoke all on private.backup_verification_runs from public,anon,authenticated;
grant select,insert on private.backup_verification_runs to pitchside_api;
grant update(status,phase,error_code,completed_at) on private.backup_verification_runs to pitchside_api;
create function private.guard_backup_verification() returns trigger language plpgsql set search_path='' as $$
begin
 if old.status<>'running' or (new.id,new.scope,new.revision,new.started_at,new.deadline_at)
   is distinct from (old.id,old.scope,old.revision,old.started_at,old.deadline_at) then
   raise exception 'Backup verification receipt is immutable' using errcode='42501';
 end if;
 return new;
end $$;
create trigger backup_verification_identity before update on private.backup_verification_runs
 for each row execute function private.guard_backup_verification();
