alter table private.connect_accounts
 add column ops_revision integer not null default 1 check(ops_revision>0),
 add column ops_retry_count integer not null default 0 check(ops_retry_count between 0 and 3);
create function private.bump_connect_revision() returns trigger language plpgsql set search_path='' as $$
begin new.ops_revision=old.ops_revision+1; return new; end $$;
create trigger connect_revision before update on private.connect_accounts for each row execute function private.bump_connect_revision();
revoke all on function private.bump_connect_revision() from public,anon,authenticated;
grant update(ops_retry_count) on private.connect_accounts to pitchside_api;
create table private.connect_operations (
 request_id uuid primary key,
 connect_id uuid not null references private.connect_accounts(id),
 actor_id uuid not null references public.profiles(id),
 request_hash text not null check(request_hash ~ '^[a-f0-9]{64}$'),
 action text not null check(action in('reconcile','retry')),
 reason text not null check(reason in('provider_dashboard_review','transient_provider_failure','configuration_corrected')),
 outcome text not null check(outcome in('linked','retried')),
 created_at timestamptz not null default clock_timestamp(),
 check((action='reconcile' and outcome='linked' and reason='provider_dashboard_review') or (action='retry' and outcome='retried' and reason in('transient_provider_failure','configuration_corrected')))
);
create index connect_operations_history on private.connect_operations(connect_id,created_at,request_id);
create index connect_operations_actor on private.connect_operations(actor_id,created_at,request_id);
alter table private.connect_operations enable row level security;
create policy connect_operations_runtime on private.connect_operations to pitchside_api using(true) with check(true);
revoke all on private.connect_operations from public,anon,authenticated;
grant select,insert on private.connect_operations to pitchside_api;
create trigger live_connect_operator before insert on private.connect_operations for each row execute function private.guard_live_account_write('actor_id');
