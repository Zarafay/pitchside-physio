alter table private.deliveries add column email_queue_scope text;
alter table private.deliveries add constraint email_queue_binding check (
 email_queue_scope is null or (channel='email' and email_provider='ses' and email_provider_scope is not null and length(email_queue_scope) between 1 and 1024)
);
create function private.guard_email_queue_binding() returns trigger language plpgsql set search_path='' as $$
begin
 if old.email_queue_scope is not null and
 (new.email_queue_scope,new.email_provider,new.email_provider_scope) is distinct from
 (old.email_queue_scope,old.email_provider,old.email_provider_scope) then
 raise exception 'Email queue identity cannot change'; end if;
 if old.email_queue_scope is not null and new.attempts < old.attempts then
 raise exception 'Queued email attempts cannot rewind'; end if;
 return new;
end $$;
create trigger email_queue_binding_immutable before update on private.deliveries for each row execute function private.guard_email_queue_binding();
create table private.email_publications (
 id uuid primary key default gen_random_uuid(),
 delivery_id uuid not null references private.deliveries(id) on delete cascade,
 queue_scope text not null check(length(queue_scope) between 1 and 1024),
 delivery_attempt integer not null check(delivery_attempt between 0 and 5),
 status text not null default 'pending' check(status in('pending','publishing','published','consumed','held')),
 attempts integer not null default 0 check(attempts between 0 and 6),
 claim_token uuid,
 lease_expires_at timestamptz,
 send_started_at timestamptz,
 started_claim_token uuid,
 delivery_claim_token uuid,
 next_attempt_at timestamptz not null default clock_timestamp(),
 provider_id text check(length(provider_id) between 1 and 200),
 error text,
 consumed_at timestamptz,
 created_at timestamptz not null default clock_timestamp(),
 unique(delivery_id,delivery_attempt),
 check((status='publishing')=(claim_token is not null and lease_expires_at is not null))
);
create function private.guard_email_publication() returns trigger language plpgsql set search_path='' as $$
begin
 if (new.id,new.delivery_id,new.queue_scope,new.delivery_attempt,new.created_at)
 is distinct from (old.id,old.delivery_id,old.queue_scope,old.delivery_attempt,old.created_at)
 then raise exception 'Email publication identity cannot change'; end if;
 if old.delivery_claim_token is not null and new.delivery_claim_token is distinct from old.delivery_claim_token then
 raise exception 'Email publication claim cannot change'; end if;
 return new;
end $$;
create trigger email_publication_immutable before update on private.email_publications for each row execute function private.guard_email_publication();
create index email_publications_work on private.email_publications(queue_scope,next_attempt_at,delivery_id) where status in('pending','publishing');
create index email_queue_work on private.deliveries(email_queue_scope,next_attempt_at,created_at,id) where channel='email' and status='queued';
revoke all on private.email_publications from public,anon,authenticated;
grant select,insert,update on private.email_publications to pitchside_api;
revoke all on function private.guard_email_queue_binding(),private.guard_email_publication() from public,anon,authenticated;
