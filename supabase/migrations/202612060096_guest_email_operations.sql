alter table private.guest_support_challenges
 add column ops_revision integer not null default 1 check(ops_revision>0),
 add column ops_retry_count integer not null default 0 check(ops_retry_count between 0 and 2),
 add column ops_closed_at timestamptz,
 add column ops_closed_by uuid,
 add column ops_capture_id text,
 add column ops_reconciled_at timestamptz;
alter table private.guest_support_deliveries
 add column ops_revision integer not null default 1 check(ops_revision>0),
 add column ops_retry_count integer not null default 0 check(ops_retry_count between 0 and 2),
 add column ops_closed_at timestamptz,
 add column ops_closed_by uuid,
 add column ops_capture_id text,
 add column ops_reconciled_at timestamptz;
create function private.bump_guest_mail_revision() returns trigger language plpgsql set search_path='' as $$
begin new.ops_revision:=old.ops_revision+1; return new; end $$;
create trigger guest_code_revision before update on private.guest_support_challenges for each row execute function private.bump_guest_mail_revision();
create trigger guest_update_revision before update on private.guest_support_deliveries for each row execute function private.bump_guest_mail_revision();
revoke all on function private.bump_guest_mail_revision() from public,anon,authenticated;
grant update(ops_retry_count,ops_closed_at,ops_closed_by,ops_capture_id,ops_reconciled_at) on private.guest_support_challenges,private.guest_support_deliveries to pitchside_api;
create table private.guest_mail_operations (
 request_id uuid primary key,
 kind text not null check(kind in('verification','update')),
 delivery_id uuid not null,
 actor_id uuid not null,
 request_hash text not null check(request_hash ~ '^[a-f0-9]{64}$'),
 action text not null check(action in('reconcile','retry','close')),
 reason text not null check(length(reason) between 10 and 1000),
 outcome text not null,
 created_at timestamptz not null default clock_timestamp()
);
alter table private.guest_mail_operations enable row level security;
create policy guest_mail_operations_runtime on private.guest_mail_operations to pitchside_api using(true) with check(true);
revoke all on private.guest_mail_operations from public,anon,authenticated;
grant select,insert on private.guest_mail_operations to pitchside_api;
create index guest_mail_operations_delivery on private.guest_mail_operations(kind,delivery_id,created_at,request_id);
create index guest_code_attention on private.guest_support_challenges(created_at,id) where mail_status in('failed','ambiguous') and ops_closed_at is null;
create index guest_update_attention on private.guest_support_deliveries(created_at,id) where status in('failed','ambiguous') and ops_closed_at is null;
alter table private.operational_incidents drop constraint operational_incidents_component_check;
alter table private.operational_incidents add constraint operational_incidents_component_check check(component in('outbox','email','guest_email','push','worker','backup','security'));
