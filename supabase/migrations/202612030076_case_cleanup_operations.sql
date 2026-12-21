alter table private.case_file_cleanup
 add column id uuid not null default gen_random_uuid() unique,
 add column revision integer not null default 1 check(revision>0),
 add column cycle integer not null default 1 check(cycle>0),
 add column incident_open boolean not null default false,
 add column last_failed_at timestamptz;
update private.case_file_cleanup set incident_open=true,last_failed_at=clock_timestamp() where status='failed';
create index case_cleanup_due on private.case_file_cleanup(next_attempt_at,storage_path) where status in('queued','removed');
create index case_cleanup_expired on private.case_file_cleanup(lease_expires_at,storage_path) where status='removing';
create index case_cleanup_history on private.case_file_cleanup(requested_at,id);
grant update(revision,cycle,incident_open,last_failed_at) on private.case_file_cleanup to pitchside_api;
