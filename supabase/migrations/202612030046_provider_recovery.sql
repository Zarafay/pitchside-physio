alter table private.provider_events
 add column first_source text not null default 'webhook' check(first_source in('webhook','provider_api')),
 add column webhook_received_at timestamptz,
 add column api_recovered_at timestamptz;
update private.provider_events set webhook_received_at=received_at;

create table private.provider_recovery_runs (
 id uuid primary key default gen_random_uuid(),
 account_id text not null check(account_id ~ '^acct_[A-Za-z0-9_]+$'),
 window_start bigint not null check(window_start>0),
 window_end bigint not null check(window_end>=window_start),
 cursor text,
 status text not null default 'pending' check(status in('pending','running','succeeded','failed','review')),
 claim_token uuid,lease_until timestamptz,
 pages integer not null default 0,events_seen integer not null default 0,
 failures integer not null default 0,retry_count integer not null default 0,
 error text,next_attempt_at timestamptz not null default now(),
 created_at timestamptz not null default now(),finished_at timestamptz,
 check((status='running')=(claim_token is not null and lease_until is not null))
);
-- One unfinished platform recovery, including operator-held failures. An account
-- change must never silently inherit or bypass another account's checkpoint.
create unique index provider_recovery_one_open on private.provider_recovery_runs((true)) where status<>'succeeded';
create index provider_recovery_history on private.provider_recovery_runs(created_at desc,id desc);
revoke all on private.provider_recovery_runs from public,anon,authenticated;
grant select,insert,update on private.provider_recovery_runs to pitchside_api;
