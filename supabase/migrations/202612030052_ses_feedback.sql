create table private.email_provider_attempts (
 id uuid primary key,
 delivery_id uuid not null references private.deliveries(id) on delete cascade,
 provider_scope text not null check(length(provider_scope) between 1 and 1024),
 recipient text not null check(length(recipient) between 3 and 320),
 content_hash text not null check(content_hash ~ '^[a-f0-9]{64}$'),
 started_at timestamptz not null default clock_timestamp(),
 provider_id text check(provider_id ~ '^[A-Za-z0-9_-]{1,200}$'),
 unique(provider_scope,provider_id)
);
create index email_provider_attempt_history on private.email_provider_attempts(delivery_id,started_at,id);
create function private.guard_email_attempt() returns trigger language plpgsql set search_path='' as $$
begin
 if (to_jsonb(new)-'provider_id') is distinct from (to_jsonb(old)-'provider_id')
 or (old.provider_id is not null and new.provider_id is distinct from old.provider_id)
 then raise exception 'Email attempt evidence is immutable'; end if;
 return new;
end $$;
create trigger email_attempt_immutable before update on private.email_provider_attempts
 for each row execute function private.guard_email_attempt();

create table private.email_provider_receipts (
 topic_arn text not null,
 message_id uuid not null,
 attempt_id uuid not null references private.email_provider_attempts(id) on delete cascade,
 provider_id text not null,
 event_type text not null check(event_type in ('Send','Delivery','DeliveryDelay','Bounce','Complaint','Reject','Rendering Failure')),
 occurred_at timestamptz not null,
 bounce_type text check(bounce_type in ('Permanent','Transient','Undetermined')),
 digest text not null check(digest ~ '^[a-f0-9]{64}$'),
 created_at timestamptz not null default clock_timestamp(),
 primary key(topic_arn,message_id)
);
create index email_receipt_attempt on private.email_provider_receipts(attempt_id,occurred_at);

create table private.email_feedback_holds (
 id uuid primary key default gen_random_uuid(),
 queue_arn text not null,
 message_id text not null check(length(message_id) between 1 and 200),
 digest text not null check(digest ~ '^[a-f0-9]{64}$'),
 reason text not null check(reason in ('invalid_envelope','invalid_event','unknown_attempt','mismatched_attempt','conflicting_receipt','conflicting_provider_id','invalid_time')),
 created_at timestamptz not null default clock_timestamp(),
 unique(queue_arn,message_id,digest)
);

alter table private.deliveries
 add column email_attempt_token uuid,
 add column email_feedback_status text check(email_feedback_status in ('accepted','delivered','delayed','bounced','complained','rejected','review')),
 add column email_feedback_at timestamptz;

revoke all on private.email_provider_attempts,private.email_provider_receipts,private.email_feedback_holds from public,anon,authenticated;
grant select,insert,update on private.email_provider_attempts to pitchside_api;
grant select,insert on private.email_provider_receipts,private.email_feedback_holds to pitchside_api;
grant insert,update on private.email_suppressions to pitchside_api;
revoke all on function private.guard_email_attempt() from public,anon,authenticated;
