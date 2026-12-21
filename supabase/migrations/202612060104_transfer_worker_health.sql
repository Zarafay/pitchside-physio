-- Independent transfer dispatch: slow provider calls cannot delay callbacks or notifications.
alter table private.worker_health drop constraint worker_health_task_check;
alter table private.worker_health add constraint worker_health_task_check check(task in('rate-maintenance','closure-maintenance','email-identity-maintenance','account-closures','scheduling','payment-cancellations','refund-dispatch','transfer-dispatch','provider-recovery','provider-events','document-scans','case-file-scans','case-file-cleanup','notifications','operational-monitor'));
alter table private.operational_incidents drop constraint operational_incidents_worker_task_check;
alter table private.operational_incidents add constraint operational_incidents_worker_task_check check(worker_task in('rate-maintenance','closure-maintenance','email-identity-maintenance','account-closures','scheduling','payment-cancellations','refund-dispatch','transfer-dispatch','provider-recovery','provider-events','document-scans','case-file-scans','case-file-cleanup','notifications','operational-monitor'));
insert into private.worker_health(scope,task,interval_ms,grace_seconds,failure_threshold,policy_version,success_due_at)
values('local-background','transfer-dispatch',5000,120,3,'local-worker-health-v1',clock_timestamp()+interval '125 seconds');
