alter table private.email_provider_attempts
 add column observation_revision bigint not null default nextval('private.operational_observation_revision'),
 add column health_outcome text check(health_outcome in('accepted','blocked'));
create or replace function private.guard_email_attempt() returns trigger language plpgsql set search_path='' as $$
begin
 if (to_jsonb(new)-'provider_id'-'health_outcome') is distinct from (to_jsonb(old)-'provider_id'-'health_outcome')
 or (old.provider_id is not null and new.provider_id is distinct from old.provider_id)
 or (old.health_outcome is not null and new.health_outcome is distinct from old.health_outcome)
 or (new.health_outcome='accepted' and new.provider_id is null)
 then raise exception 'Email attempt evidence is immutable'; end if;
 return new;
end $$;

-- Keep the source high-water mark even when delivery retention removes attempts.
-- An older response cannot reopen a source after newer successful acceptance.
create table private.email_provider_health (
 source_key text primary key check(source_key ~ '^[a-f0-9]{64}$'),
 source_revision bigint not null check(source_revision>0),
 outcome text not null check(outcome in('accepted','blocked')),
 observed_at timestamptz not null default clock_timestamp()
);
alter table private.email_provider_health enable row level security;
create policy email_provider_health_runtime on private.email_provider_health to pitchside_api using(true) with check(true);
revoke all on private.email_provider_health from public,anon,authenticated;
grant select,insert on private.email_provider_health to pitchside_api;
grant update(source_revision,outcome,observed_at) on private.email_provider_health to pitchside_api;
