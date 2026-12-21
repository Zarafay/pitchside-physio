alter table private.push_jobs
 add column feedback_status text check(feedback_status in('service_accepted','failed','review')),
 add column feedback_at timestamptz;
create index push_attempt_provider on private.push_attempts(provider_id) where provider_id is not null;
create table private.push_receipts (
 source_scope text not null,log_group text not null,event_id text not null,
 attempt_id uuid not null references private.push_attempts on delete cascade,
 provider_id text not null,status text not null check(status in('SUCCESS','FAILURE')),
 invalid_token boolean not null,logged_at timestamptz not null,published_at timestamptz not null,
 digest text not null check(digest ~ '^[a-f0-9]{64}$'),created_at timestamptz not null default clock_timestamp(),
 primary key(source_scope,log_group,event_id)
);
create index push_receipt_attempt on private.push_receipts(attempt_id,logged_at);
create table private.push_feedback_holds (
 id uuid primary key default gen_random_uuid(),queue_arn text not null,message_id text not null,
 digest text not null check(digest ~ '^[a-f0-9]{64}$'),
 reason text not null check(reason in('invalid_event','unknown_attempt','mismatched_attempt','conflicting_receipt','conflicting_outcome','invalid_time')),
 created_at timestamptz not null default clock_timestamp(),unique(queue_arn,message_id,digest)
);
create function private.guard_push_receipt() returns trigger language plpgsql set search_path='' as $$
begin raise exception 'Push feedback receipts are immutable';end $$;
create trigger push_receipt_immutable before update on private.push_receipts
 for each row execute function private.guard_push_receipt();
revoke all on private.push_receipts,private.push_feedback_holds from public,anon,authenticated;
grant select,insert on private.push_receipts,private.push_feedback_holds to pitchside_api;
revoke all on function private.guard_push_receipt() from public,anon,authenticated;
