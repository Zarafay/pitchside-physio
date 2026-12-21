-- Explicit restricted server policies; browser roles retain no access.
create policy security_activity_runtime on private.security_activity_reports to pitchside_api using(true) with check(true);
create policy security_activity_transition_runtime on private.security_activity_transitions to pitchside_api using(true) with check(true);
revoke all on private.security_activity_reports,private.security_activity_transitions from pitchside_api;
grant select,insert on private.security_activity_reports,private.security_activity_transitions to pitchside_api;
grant update(status,version,incident_id,public_note,updated_at) on private.security_activity_reports to pitchside_api;
