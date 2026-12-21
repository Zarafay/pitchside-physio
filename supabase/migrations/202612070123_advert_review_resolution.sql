alter table private.advert_payment_orders add column review_version integer not null default 0 check(review_version>=0);
create function private.advance_advert_review_version() returns trigger language plpgsql set search_path='' as $$
begin
 if new.review_version<>old.review_version then raise exception 'Advert review version is server managed' using errcode='42501'; end if;
 if new is distinct from old then new.review_version=old.review_version+1; end if;
 return new;
end $$;
create trigger advert_review_version before update on private.advert_payment_orders for each row execute function private.advance_advert_review_version();

create table private.advert_review_resolutions (
 id uuid primary key default gen_random_uuid(),
 command_id uuid not null unique,
 order_id uuid not null references private.advert_payment_orders(id),
 event_id uuid not null references private.advert_provider_events(id),
 platform_id text not null,
 object_id text not null,
 prior_version integer not null check(prior_version>=0),
 prior_reason text not null check(prior_reason in('missing_binding','processing_failed','event_order_ambiguous','idempotency_window_expired')),
 provider_status text not null check(provider_status in('requires_payment_method','requires_action','processing','succeeded','canceled')),
 request_fingerprint text not null check(request_fingerprint ~ '^[a-f0-9]{64}$'),
 evidence_fingerprint text not null check(evidence_fingerprint ~ '^[a-f0-9]{64}$'),
 reviewed_events jsonb not null check(jsonb_typeof(reviewed_events)='array' and jsonb_array_length(reviewed_events)<=100),
 outcome text not null check(outcome in('pending','cancelled','published','review_required','paid')),
 actor_id uuid not null,
 auth_session_id uuid not null,
 reason text not null check(length(reason) between 10 and 500),
 created_at timestamptz not null default clock_timestamp()
);
create index advert_resolution_history on private.advert_review_resolutions(order_id,created_at desc,id);
alter table private.advert_review_resolutions enable row level security;
create policy advert_resolution_runtime on private.advert_review_resolutions to pitchside_api using(true) with check(true);
revoke all on private.advert_review_resolutions from public,anon,authenticated;
grant select,insert on private.advert_review_resolutions to pitchside_api;
create function private.guard_advert_review_resolution() returns trigger language plpgsql set search_path='' as $$
begin
 if tg_op='UPDATE' then raise exception 'Advert review resolution is immutable' using errcode='42501'; end if;
 if not exists(select 1 from private.advert_payment_orders a join private.advert_provider_events e on e.id=new.event_id
 where a.id=new.order_id and a.platform_id=new.platform_id and a.provider_object_id=new.object_id
 and e.order_id=a.id and e.job_id=a.job_id and e.platform_id=a.platform_id and e.object_id=a.provider_object_id
 and a.review_version>new.prior_version and a.status=new.outcome) then
 raise exception 'Advert resolution binding mismatch' using errcode='23514'; end if;
 perform 1 from public.profiles where id=new.actor_id for share;
 if not private.has_staff_permission(new.actor_id,'finance') or not exists(select 1 from private.active_auth_session(new.auth_session_id,new.actor_id) s where s.aal='aal2' and s.factor_status='verified') then
 raise exception 'Current finance verification is required' using errcode='42501'; end if;
 return new;
end $$;
create trigger advert_resolution_binding before insert or update on private.advert_review_resolutions for each row execute function private.guard_advert_review_resolution();

create or replace function private.can_read_finance_notice(eid uuid,uid uuid) returns boolean
language sql stable security definer set search_path='' as $$
 select exists(select 1 from private.outbox e join public.profiles p on p.id=uid
 where e.id=eid and uid=any(e.recipient_ids) and p.account_state='active' and p.verification_status<>'suspended'
 and (e.resource_type<>'advert_provider_event' or e.event_type<>'finance.reconciliation_mismatch' or exists(select 1 from private.advert_provider_events pe where pe.id=e.resource_id and pe.status='review' and e.metadata->>'reason'=pe.error))
 and (e.resource_type<>'advert_review_resolution' or exists(select 1 from private.advert_review_resolutions r where r.id=e.resource_id and e.event_type='finance.advert_review_resolved' and e.metadata->>'advert_order_id'=r.order_id::text))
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
