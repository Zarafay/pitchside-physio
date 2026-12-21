create table private.advert_creation_reconciliations (
 id uuid primary key default gen_random_uuid(),
 order_id uuid not null unique references private.advert_payment_orders(id),
 platform_id text not null check(platform_id ~ '^acct_[A-Za-z0-9_]+$'),
 object_id text not null check(object_id ~ '^pi_[A-Za-z0-9_]+$'),
 provider_event_id text not null check(provider_event_id ~ '^evt_[A-Za-z0-9_]+$'),
 provider_request_id text not null check(provider_request_id ~ '^req_[A-Za-z0-9_]+$'),
 event_created bigint not null check(event_created>0),
 fingerprint text not null check(fingerprint ~ '^[a-f0-9]{64}$'),
 actor_id uuid not null,
 auth_session_id uuid not null,
 reason text not null check(length(reason) between 10 and 500),
 created_at timestamptz not null default clock_timestamp(),
 unique(platform_id,provider_event_id),
 unique(platform_id,object_id)
);
alter table private.advert_creation_reconciliations enable row level security;
create policy advert_creation_runtime on private.advert_creation_reconciliations to pitchside_api using(true) with check(true);
revoke all on private.advert_creation_reconciliations from public,anon,authenticated;
grant select,insert on private.advert_creation_reconciliations to pitchside_api;
create function private.guard_advert_creation_reconciliation() returns trigger language plpgsql set search_path='' as $$
begin
 if tg_op='UPDATE' then raise exception 'Advert creation evidence is immutable' using errcode='42501'; end if;
 if not exists(select 1 from private.advert_payment_orders a where a.id=new.order_id and a.platform_id=new.platform_id and a.provider_object_id=new.object_id and a.create_started_at is not null
 and new.event_created between floor(extract(epoch from a.create_started_at))-300 and floor(extract(epoch from a.create_started_at))+23*3600+300) then
 raise exception 'Advert creation evidence does not match the original instruction' using errcode='23514'; end if;
 perform 1 from public.profiles where id=new.actor_id for share;
 if not private.has_staff_permission(new.actor_id,'finance') or not exists(select 1 from private.active_auth_session(new.auth_session_id,new.actor_id) s where s.aal='aal2' and s.factor_status='verified') then
 raise exception 'Current finance verification is required' using errcode='42501'; end if;
 return new;
end $$;
create trigger advert_creation_evidence_binding before insert or update on private.advert_creation_reconciliations for each row execute function private.guard_advert_creation_reconciliation();

create or replace function private.can_read_finance_notice(eid uuid,uid uuid) returns boolean
language sql stable security definer set search_path='' as $$
 select exists(select 1 from private.outbox e join public.profiles p on p.id=uid
 where e.id=eid and uid=any(e.recipient_ids) and p.account_state='active' and p.verification_status<>'suspended'
 and (e.resource_type<>'advert_creation_reconciliation' or exists(select 1 from private.advert_creation_reconciliations r join private.advert_payment_orders a on a.id=r.order_id
 where r.id=e.resource_id and e.event_type='finance.advert_creation_reconciled' and e.metadata->>'advert_order_id'=r.order_id::text and a.platform_id=r.platform_id and a.provider_object_id=r.object_id))
 and (e.resource_type<>'advert_recovery_run' or exists(select 1 from private.advert_recovery_runs r where r.id=e.resource_id
 and e.metadata->>'advert_scan_id'=r.id::text and e.metadata->>'recovery_retry_count'=r.retry_count::text
 and ((e.event_type='finance.reconciliation_mismatch' and r.status in('failed','review'))
 or (e.event_type='finance.recovery_retried' and r.status in('pending','running'))
 or (e.event_type='finance.recovery_resumed' and r.status='succeeded'))))
 and (private.has_staff_permission(uid,'finance') or (
 e.event_type in('refund.requested','refund.processing','refund.succeeded','refund.failed','payment.cancellation_confirmed','payment.late_success_review')
 and e.resource_type='booking' and exists(select 1 from public.bookings b where b.id=e.resource_id and b.payer_id=uid))))
$$;
