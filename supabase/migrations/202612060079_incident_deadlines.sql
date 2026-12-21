alter table private.operational_incidents
 add column acknowledgement_seconds integer not null default 1800 check(acknowledgement_seconds>0),
 add column acknowledgement_policy_version text not null default 'local-2026-12-v1' check(length(acknowledgement_policy_version) between 1 and 80),
 add column acknowledgement_due_at timestamptz;
update private.operational_incidents set acknowledgement_due_at=opened_at+(acknowledgement_seconds*interval '1 second');
alter table private.operational_incidents
 alter column acknowledgement_due_at set default (clock_timestamp()+interval '30 minutes'),
 alter column acknowledgement_due_at set not null;
create index operational_incident_reminders on private.operational_incidents(acknowledgement_due_at,id) where status='open' and reminded_at is null;
grant update(acknowledgement_seconds,acknowledgement_policy_version,acknowledgement_due_at) on private.operational_incidents to pitchside_api;
