alter table private.outbox add column queue_scope text check(length(queue_scope) between 1 and 1024);
create function private.guard_outbox_queue_scope() returns trigger language plpgsql set search_path='' as $$
begin
 if old.queue_scope is not null and new.queue_scope is distinct from old.queue_scope then
 raise exception 'Outbox queue identity cannot change'; end if;
 return new;
end $$;
create trigger outbox_queue_scope_immutable before update on private.outbox for each row execute function private.guard_outbox_queue_scope();
create table private.outbox_publications (
 id uuid primary key default gen_random_uuid(),
 event_id uuid not null references private.outbox(id) on delete cascade,
 queue_scope text not null check(length(queue_scope) between 1 and 1024),
 replay_count integer not null check(replay_count>=0),
 fanout_attempt integer not null check(fanout_attempt>=0),
 status text not null default 'pending' check(status in ('pending','publishing','published','consumed','held')),
 attempts integer not null default 0 check(attempts between 0 and 6),
 claim_token uuid,
 lease_expires_at timestamptz,
 send_started_at timestamptz,
 next_attempt_at timestamptz not null default clock_timestamp(),
 provider_id text check(length(provider_id) between 1 and 200),
 error text,
 consumed_at timestamptz,
 created_at timestamptz not null default clock_timestamp(),
 unique(event_id,replay_count,fanout_attempt),
 check((status='publishing')=(claim_token is not null and lease_expires_at is not null))
);
create index outbox_publications_work on private.outbox_publications(queue_scope,next_attempt_at,event_id) where status in('pending','publishing');
create index outbox_queue_work on private.outbox(queue_scope,next_attempt_at,created_at,id) where processed_at is null and dead_lettered_at is null;
create function private.guard_outbox_publication() returns trigger language plpgsql set search_path='' as $$
begin
 if (new.id,new.event_id,new.queue_scope,new.replay_count,new.fanout_attempt,new.created_at)
 is distinct from (old.id,old.event_id,old.queue_scope,old.replay_count,old.fanout_attempt,old.created_at)
 then raise exception 'Outbox publication identity cannot change'; end if;
 return new;
end $$;
create trigger outbox_publication_immutable before update on private.outbox_publications for each row execute function private.guard_outbox_publication();
revoke all on private.outbox_publications from public,anon,authenticated;
grant select,insert,update on private.outbox_publications to pitchside_api;
revoke all on function private.guard_outbox_publication(),private.guard_outbox_queue_scope() from public,anon,authenticated;
