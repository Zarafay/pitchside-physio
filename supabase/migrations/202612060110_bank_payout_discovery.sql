create table private.bank_payout_scans (
 id uuid primary key default gen_random_uuid(),
 connect_id uuid not null unique references private.connect_accounts(id),
 created_at timestamptz not null default clock_timestamp(),
 cycle integer not null default 0 check(cycle>=0),
 revision bigint not null default 1 check(revision>0),
 in_progress boolean not null default false,
 cutoff bigint check(cutoff>=0),
 cursor text check(cursor ~ '^po_[A-Za-z0-9_]{1,120}$'),
 cursor_created bigint check(cursor_created>=0),
 pages integer not null default 0 check(pages between 0 and 10000),
 discovered integer not null default 0 check(discovered>=0),
 attempts integer not null default 0 check(attempts between 0 and 6),
 retry_count integer not null default 0 check(retry_count between 0 and 3),
 claim_token uuid,
 lease_until timestamptz,
 next_attempt_at timestamptz not null default clock_timestamp(),
 last_completed_at timestamptz,
 error_code text check(error_code in('unavailable','invalid_page','page_limit')),
 check((cursor is null)=(cursor_created is null)),
 check(not in_progress or cutoff is not null)
);
create index bank_payout_scans_due on private.bank_payout_scans(next_attempt_at,id);
create table private.bank_payout_scan_pages (
 id uuid primary key default gen_random_uuid(),
 scan_id uuid not null references private.bank_payout_scans(id),
 cycle integer not null check(cycle>0),
 page integer not null check(page between 1 and 10000),
 cursor_hash text check(cursor_hash ~ '^[a-f0-9]{64}$'),
 identities_hash text not null check(identities_hash ~ '^[a-f0-9]{64}$'),
 item_count integer not null check(item_count between 0 and 50),
 discovered integer not null check(discovered between 0 and item_count),
 complete boolean not null,
 created_at timestamptz not null default clock_timestamp(),
 unique(scan_id,cycle,page),
 unique(scan_id,cycle,cursor_hash)
);
alter table private.bank_payout_scans enable row level security;
alter table private.bank_payout_scan_pages enable row level security;
create policy bank_payout_scans_runtime on private.bank_payout_scans to pitchside_api using(true) with check(true);
create policy bank_payout_scan_pages_runtime on private.bank_payout_scan_pages to pitchside_api using(true) with check(true);
revoke all on private.bank_payout_scans,private.bank_payout_scan_pages from public,anon,authenticated;
grant select,insert on private.bank_payout_scans,private.bank_payout_scan_pages to pitchside_api;
grant update(cycle,revision,in_progress,cutoff,cursor,cursor_created,pages,discovered,attempts,retry_count,claim_token,lease_until,next_attempt_at,last_completed_at,error_code) on private.bank_payout_scans to pitchside_api;
alter table private.operational_incidents drop constraint operational_incidents_component_check;
alter table private.operational_incidents add constraint operational_incidents_component_check check(component in('outbox','email','guest_email','push','worker','backup','security','bank_payout'));
alter table private.worker_health drop constraint worker_health_task_check;
alter table private.worker_health add constraint worker_health_task_check check(task in('rate-maintenance','closure-maintenance','email-identity-maintenance','account-closures','scheduling','payment-cancellations','refund-dispatch','transfer-dispatch','bank-payout-sync','bank-payout-discovery','provider-recovery','provider-events','document-scans','case-file-scans','case-file-cleanup','notifications','operational-monitor'));
alter table private.operational_incidents drop constraint operational_incidents_worker_task_check;
alter table private.operational_incidents add constraint operational_incidents_worker_task_check check(worker_task in('rate-maintenance','closure-maintenance','email-identity-maintenance','account-closures','scheduling','payment-cancellations','refund-dispatch','transfer-dispatch','bank-payout-sync','bank-payout-discovery','provider-recovery','provider-events','document-scans','case-file-scans','case-file-cleanup','notifications','operational-monitor'));
insert into private.worker_health(scope,task,interval_ms,grace_seconds,failure_threshold,policy_version,success_due_at)
values('local-background','bank-payout-discovery',5000,120,3,'local-worker-health-v1',clock_timestamp()+interval '125 seconds');
