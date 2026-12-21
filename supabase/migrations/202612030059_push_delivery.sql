create table private.push_jobs(
 id uuid primary key default gen_random_uuid(),
 delivery_id uuid not null references private.deliveries on delete cascade,
 device_id uuid not null,user_id uuid not null,session_id uuid not null,
 token_hash text not null check(token_hash ~ '^[a-f0-9]{64}$'),
 provider_scope text not null check(length(provider_scope) between 1 and 2048),
 status text not null default 'queued' check(status in('queued','sending','accepted','suppressed','failed','ambiguous')),
 attempts integer not null default 0 check(attempts between 0 and 6),
 next_attempt_at timestamptz not null default now(),claim_token uuid,lease_expires_at timestamptz,
 device_revision integer,started_at timestamptz,provider_id text,error text,
 created_at timestamptz not null default now(),updated_at timestamptz not null default now(),
 unique(delivery_id,device_id)
);
create index push_jobs_due on private.push_jobs(provider_scope,next_attempt_at,id) where status='queued';
create index push_jobs_device on private.push_jobs(device_id);
create table private.push_attempts(
 id uuid primary key,job_id uuid not null references private.push_jobs on delete cascade,
 device_revision integer not null,endpoint text not null,started_at timestamptz not null default clock_timestamp(),
 outcome text check(outcome in('accepted','retryable','permanent','ambiguous','invalid_token')),
 provider_id text,finished_at timestamptz,
 check((outcome is null and finished_at is null and provider_id is null) or (outcome is not null and finished_at is not null)),
 check((outcome='accepted' and provider_id is not null) or (outcome is distinct from 'accepted' and provider_id is null))
);
create function private.guard_push_identity() returns trigger language plpgsql set search_path='' as $$
begin
 if TG_TABLE_NAME='push_jobs' then
  if (new.id,new.delivery_id,new.device_id,new.user_id,new.session_id,new.token_hash,new.provider_scope,new.created_at)
   is distinct from (old.id,old.delivery_id,old.device_id,old.user_id,old.session_id,old.token_hash,old.provider_scope,old.created_at)
   then raise exception 'Push delivery identity is immutable';end if;
 else
  if (new.id,new.job_id,new.device_revision,new.endpoint,new.started_at) is distinct from
   (old.id,old.job_id,old.device_revision,old.endpoint,old.started_at)
   or (old.outcome is not null and new is distinct from old)
   then raise exception 'Push attempt evidence is immutable';end if;
 end if;return new;
end $$;
create trigger push_job_identity before update on private.push_jobs for each row execute function private.guard_push_identity();
create trigger push_attempt_identity before update on private.push_attempts for each row execute function private.guard_push_identity();
revoke all on private.push_jobs,private.push_attempts from public,anon,authenticated;
revoke all on function private.guard_push_identity() from public,anon,authenticated;
grant select,insert,update on private.push_jobs,private.push_attempts to pitchside_api;
