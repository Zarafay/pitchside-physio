-- Discovery/optional work has independent workers and transport queues. Unknown
-- events remain essential so catalog mistakes cannot silently demote security.
create function private.notification_work_class(event_type text) returns text
language sql immutable parallel safe set search_path='' as $$
 select case when event_type in ('job.match_found','replacement.match_found','advert.match_found','review.requested')
 then 'discovery' else 'essential' end
$$;
revoke all on function private.notification_work_class(text) from public,anon,authenticated;
grant execute on function private.notification_work_class(text) to pitchside_api;
create index outbox_work_class_turn on private.outbox(private.notification_work_class(event_type),queue_scope,coalesce(fanout_updated_at,created_at),id)
 where processed_at is null and dead_lettered_at is null;

alter table private.worker_health drop constraint worker_health_task_check;
alter table private.worker_health add constraint worker_health_task_check check(task in('rate-maintenance','closure-maintenance','email-identity-maintenance','account-closures','scheduling','payment-cancellations','refund-dispatch','transfer-dispatch','bank-payout-sync','bank-payout-discovery','provider-recovery','provider-events','document-scans','case-file-scans','case-file-cleanup','notifications','notifications-discovery','operational-monitor'));
alter table private.operational_incidents drop constraint operational_incidents_worker_task_check;
alter table private.operational_incidents add constraint operational_incidents_worker_task_check check(worker_task in('rate-maintenance','closure-maintenance','email-identity-maintenance','account-closures','scheduling','payment-cancellations','refund-dispatch','transfer-dispatch','bank-payout-sync','bank-payout-discovery','provider-recovery','provider-events','document-scans','case-file-scans','case-file-cleanup','notifications','notifications-discovery','operational-monitor'));
insert into private.worker_health(scope,task,interval_ms,grace_seconds,failure_threshold,policy_version,success_due_at)
values('local-background','notifications-discovery',2500,120,3,'local-worker-health-v1',clock_timestamp()+interval '122.5 seconds');
