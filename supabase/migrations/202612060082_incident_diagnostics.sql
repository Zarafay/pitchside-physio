-- Snapshot safe diagnostic enums on the incident, independent of health retention.
alter table private.operational_incidents
 add column source_service text check(source_service in('work_queue','notification_queue','email_queue','email_feedback')),
 add column source_role text check(source_role in('publisher','consumer')),
 add column source_operation text check(source_operation in('preflight','publish','receive','acknowledge','defer')),
 add constraint incident_source_complete check(
   num_nonnulls(source_service,source_role,source_operation)=0 or
   (num_nonnulls(source_service,source_role,source_operation)=3 and kind='ops.provider_outage' and component='worker'
    and ((source_role='publisher' and source_operation in('preflight','publish'))
      or (source_role='consumer' and source_operation in('preflight','receive','acknowledge','defer')))
    and (source_service<>'email_feedback' or (source_role='consumer' and source_operation in('preflight','receive','acknowledge'))))
 );
-- Legacy incidents can acquire diagnostics once; known source identity is immutable.
create function private.guard_incident_source() returns trigger language plpgsql set search_path='' as $$
begin
 if old.source_service is not null and
   row(new.source_service,new.source_role,new.source_operation) is distinct from
   row(old.source_service,old.source_role,old.source_operation) then
   raise exception 'Incident source identity cannot change' using errcode='23514';
 end if;
 return new;
end;
$$;
create trigger incident_source_immutable before update on private.operational_incidents
 for each row execute function private.guard_incident_source();
revoke all on function private.guard_incident_source() from public,anon,authenticated;
grant update(source_service,source_role,source_operation) on private.operational_incidents to pitchside_api;
