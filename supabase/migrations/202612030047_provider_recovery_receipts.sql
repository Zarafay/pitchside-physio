-- Run-scoped receipts prove cursor continuity and prevent repeated pages/cycles.
create table private.provider_recovery_events (
 run_id uuid not null references private.provider_recovery_runs on delete cascade,
 event_id text not null references private.provider_events,
 event_created bigint not null,
 primary key(run_id,event_id)
);
revoke all on private.provider_recovery_events from public,anon,authenticated;
grant select,insert on private.provider_recovery_events to pitchside_api;
