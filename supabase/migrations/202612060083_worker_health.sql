create table private.worker_health (
 scope text not null check(scope='local-background' or scope ~ '^test-worker-[a-f0-9-]{36}$'),
 task text not null check(task in('rate-maintenance','closure-maintenance','email-identity-maintenance','account-closures','scheduling','payment-cancellations','refund-dispatch','provider-recovery','provider-events','document-scans','case-file-scans','case-file-cleanup','notifications','operational-monitor')),
 interval_ms integer not null check(interval_ms between 10 and 60000),
 grace_seconds integer not null check(grace_seconds between 1 and 3600),
 failure_threshold integer not null check(failure_threshold between 1 and 100),
 policy_version text not null check(length(policy_version) between 1 and 80),
 created_at timestamptz not null default clock_timestamp(),
 success_due_at timestamptz not null,
 last_started_at timestamptz,
 started_revision bigint not null default 0 check(started_revision>=0),
 completed_revision bigint not null default 0 check(completed_revision>=0 and completed_revision<=started_revision),
 last_completed_at timestamptz,
 last_success_at timestamptz,
 consecutive_failures integer not null default 0 check(consecutive_failures between 0 and 100),
 failure_category text check(failure_category in('database_deadlock','database_serialization','database_lock_unavailable','database_cancelled','database_connection','database_unavailable','database_constraint','database_permission','database_schema','transport_unavailable','transport_timeout','provider_unavailable','provider_rejected','operation_cancelled','unknown')),
 failure_stage text check(failure_stage in('provider-dispute-deadlines','case-evidence-deadlines','booking-and-opportunity-transaction','payment-reservation-expiry','reschedule-expiry','booking-notices','credential-notices','opportunity-expiry','unfilled-fixtures','advert-reminders','booking-eligibility','payer-request-expiry','invitation-maintenance','ownership-maintenance','account-export-expiry','account-deletion-reviews')),
 primary key(scope,task),
 check((completed_revision=0 and last_completed_at is null) or (completed_revision>0 and last_completed_at is not null)),
 check((consecutive_failures=0 and failure_category is null and failure_stage is null) or (consecutive_failures>0 and failure_category is not null))
);
insert into private.worker_health(scope,task,interval_ms,grace_seconds,failure_threshold,policy_version,success_due_at)
select 'local-background',task,ms,120,3,'local-worker-health-v1',clock_timestamp()+(120+ms/1000.0)*interval '1 second'
from (values ('rate-maintenance',60000),('closure-maintenance',2500),('email-identity-maintenance',2500),('account-closures',2500),('scheduling',2500),('payment-cancellations',5000),('refund-dispatch',5000),('provider-recovery',5000),('provider-events',2500),('document-scans',2500),('case-file-scans',2500),('case-file-cleanup',2500),('notifications',2500),('operational-monitor',30000)) v(task,ms);
alter table private.worker_health enable row level security;
create policy worker_health_runtime on private.worker_health to pitchside_api using(true) with check(true);
revoke all on private.worker_health from public,anon,authenticated;
grant select,insert on private.worker_health to pitchside_api;
grant update(success_due_at,last_started_at,started_revision,completed_revision,last_completed_at,last_success_at,consecutive_failures,failure_category,failure_stage) on private.worker_health to pitchside_api;

alter table private.operational_incidents drop constraint operational_incidents_kind_check;
alter table private.operational_incidents add constraint operational_incidents_kind_check check(kind in('ops.queue_lag','ops.email_blocked','ops.provider_outage','ops.backup_restore_failed','ops.security_incident','ops.worker_unhealthy'));
alter table private.operational_incidents
 add column worker_task text check(worker_task in('rate-maintenance','closure-maintenance','email-identity-maintenance','account-closures','scheduling','payment-cancellations','refund-dispatch','provider-recovery','provider-events','document-scans','case-file-scans','case-file-cleanup','notifications','operational-monitor')),
 add column worker_problem text check(worker_problem in('repeated_failure','missing_success','healthy')),
 add column worker_failure_category text check(worker_failure_category in('database_deadlock','database_serialization','database_lock_unavailable','database_cancelled','database_connection','database_unavailable','database_constraint','database_permission','database_schema','transport_unavailable','transport_timeout','provider_unavailable','provider_rejected','operation_cancelled','unknown')),
 add column worker_failure_stage text check(worker_failure_stage in('provider-dispute-deadlines','case-evidence-deadlines','booking-and-opportunity-transaction','payment-reservation-expiry','reschedule-expiry','booking-notices','credential-notices','opportunity-expiry','unfilled-fixtures','advert-reminders','booking-eligibility','payer-request-expiry','invitation-maintenance','ownership-maintenance','account-export-expiry','account-deletion-reviews')),
 add constraint incident_worker_context check(
   (kind<>'ops.worker_unhealthy' and num_nonnulls(worker_task,worker_problem,worker_failure_category,worker_failure_stage)=0)
   or (kind='ops.worker_unhealthy' and component='worker' and worker_task is not null and worker_problem is not null
     and (worker_failure_stage is null or worker_failure_category is not null)
     and (worker_problem<>'healthy' or num_nonnulls(worker_failure_category,worker_failure_stage)=0))
 );
create function private.guard_incident_worker_task() returns trigger language plpgsql set search_path='' as $$
begin
 if old.worker_task is distinct from new.worker_task then
   raise exception 'Incident worker identity cannot change' using errcode='23514';
 end if;
 return new;
end;
$$;
create trigger incident_worker_identity before update on private.operational_incidents for each row execute function private.guard_incident_worker_task();
revoke all on function private.guard_incident_worker_task() from public,anon,authenticated;
grant update(worker_problem,worker_failure_category,worker_failure_stage) on private.operational_incidents to pitchside_api;
