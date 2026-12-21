create table private.provider_probe_health (
 source_key text primary key check(source_key ~ '^[a-f0-9]{64}$'),
 source_revision bigint not null check(source_revision>0),
 consecutive_failures integer not null check(consecutive_failures>=0),
 last_failure_at timestamptz,
 observed_at timestamptz not null default clock_timestamp(),
 failure_threshold integer not null check(failure_threshold between 1 and 100),
 window_seconds integer not null check(window_seconds between 1 and 86400),
 policy_version text not null check(length(policy_version) between 1 and 80)
);
alter table private.provider_probe_health enable row level security;
create policy provider_probe_runtime on private.provider_probe_health to pitchside_api using(true) with check(true);
revoke all on private.provider_probe_health from public,anon,authenticated;
grant select,insert on private.provider_probe_health to pitchside_api;
grant update(source_revision,consecutive_failures,last_failure_at,observed_at,failure_threshold,window_seconds,policy_version) on private.provider_probe_health to pitchside_api;
