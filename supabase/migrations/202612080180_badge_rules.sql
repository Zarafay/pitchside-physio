alter table private.marketplace_badges
 add column rules jsonb not null default '[]' check(jsonb_typeof(rules)='array' and jsonb_array_length(rules)<=3),
 add column automatic boolean not null default false,
 add column rule_revision integer not null default 0,
 add column next_evaluation_at timestamptz not null default now(),
 add column evaluation_cursor uuid,
 add column evaluation_started_at timestamptz,
 add column evaluation_completed_at timestamptz,
 add column evaluated_count integer not null default 0,
 add column awarded_count integer not null default 0,
 add column revoked_count integer not null default 0,
 add constraint automatic_badge_has_rules check(not automatic or jsonb_array_length(rules)>0);
alter table private.badge_awards
 add column source text not null default 'manual' check(source in('manual','automatic')),
 add column rule_revision integer,
 add column blocked_by_admin boolean not null default false;
-- Historical manual revocations remain authoritative when automation is enabled.
update private.badge_awards set blocked_by_admin=true where revoked_at is not null;
create index badge_rules_due on private.marketplace_badges(next_evaluation_at) where automatic and active;
create index badge_admin_blocks on private.badge_awards(badge_id,user_id) where blocked_by_admin;
alter table private.worker_health drop constraint worker_health_task_check;
alter table private.operational_incidents drop constraint operational_incidents_worker_task_check;
alter table private.worker_health add constraint worker_health_task_check check(task in('rate-maintenance','closure-maintenance','email-identity-maintenance','account-closures','scheduling','payment-cancellations','refund-dispatch','transfer-dispatch','bank-payout-sync','bank-payout-discovery','provider-recovery','provider-events','document-scans','case-file-scans','case-file-cleanup','notifications','notifications-discovery','auth-email','operational-monitor','badge-rules'));
alter table private.operational_incidents add constraint operational_incidents_worker_task_check check(worker_task in('rate-maintenance','closure-maintenance','email-identity-maintenance','account-closures','scheduling','payment-cancellations','refund-dispatch','transfer-dispatch','bank-payout-sync','bank-payout-discovery','provider-recovery','provider-events','document-scans','case-file-scans','case-file-cleanup','notifications','notifications-discovery','auth-email','operational-monitor','badge-rules'));
insert into private.worker_health(scope,task,interval_ms,grace_seconds,failure_threshold,policy_version,success_due_at) values('local-background','badge-rules',5000,120,3,'local-worker-health-v1',clock_timestamp()+interval '125 seconds');
