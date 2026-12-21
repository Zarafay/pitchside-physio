create sequence private.operational_observation_revision;
create table private.operational_incidents (
 id uuid primary key default gen_random_uuid(),
 kind text not null check(kind in('ops.queue_lag','ops.email_blocked','ops.provider_outage','ops.backup_restore_failed','ops.security_incident')),
 source_key text not null check(length(source_key) between 1 and 180),
 component text not null check(component in('outbox','email','push','worker','backup','security')),
 status text not null check(status in('open','acknowledged','recovered')),
 cycle integer not null default 1 check(cycle>0),
 revision integer not null default 1 check(revision>0),
 source_revision bigint not null check(source_revision>0),
 opened_at timestamptz not null default clock_timestamp(),
 observed_at timestamptz not null default clock_timestamp(),
 acknowledged_at timestamptz,
 acknowledged_by uuid references public.profiles(id) on delete set null,
 recovered_at timestamptz,
 reminded_at timestamptz,
 unique(kind,source_key)
);
create index operational_incident_attention on private.operational_incidents(opened_at,id) where status<>'recovered';
alter table private.operational_incidents enable row level security;
create policy operational_incident_runtime on private.operational_incidents to pitchside_api using(true) with check(true);
revoke all on private.operational_incidents from public,anon,authenticated;
grant select,insert on private.operational_incidents to pitchside_api;
grant update(status,cycle,revision,source_revision,observed_at,opened_at,acknowledged_at,acknowledged_by,recovered_at,reminded_at) on private.operational_incidents to pitchside_api;
grant usage,select on sequence private.operational_observation_revision to pitchside_api;
