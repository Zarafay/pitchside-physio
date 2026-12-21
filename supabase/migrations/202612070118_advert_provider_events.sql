alter table private.advert_payment_orders
 add column captured_at timestamptz,
 add column published_at timestamptz,
 add column paid_ledger_id uuid unique references public.payments(id),
 add column last_event_created bigint,
 add column last_event_id text,
 add column last_event_type text,
 add column notice_revision integer not null default 0 check(notice_revision>=0),
 add constraint advert_capture_receipt check((captured_at is null)=(paid_ledger_id is null)),
 add constraint advert_publication_receipt check(published_at is null or captured_at is not null);
alter table private.advert_payment_orders drop constraint advert_payment_orders_review_reason_check;
alter table private.advert_payment_orders add constraint advert_payment_orders_review_reason_check check(review_reason in(
 'response_mismatch','idempotency_window_expired','event_mismatch','event_order_ambiguous','late_capture','missing_binding','processing_failed'));
grant update(captured_at,published_at,paid_ledger_id,last_event_created,last_event_id,last_event_type,notice_revision) on private.advert_payment_orders to pitchside_api;
create or replace function private.guard_advert_order_binding() returns trigger language plpgsql set search_path='' as $$
begin
 if (new.id,new.job_id,new.payer_id,new.target_cycle,new.job_version,new.amount,new.currency,new.duration_days,new.policy_version,new.requested_application_deadline,new.provider,new.platform_id,new.created_at)
 is distinct from (old.id,old.job_id,old.payer_id,old.target_cycle,old.job_version,old.amount,old.currency,old.duration_days,old.policy_version,old.requested_application_deadline,old.provider,old.platform_id,old.created_at)
 or (old.provider_object_id is not null and new.provider_object_id is distinct from old.provider_object_id)
 or (old.create_started_at is not null and new.create_started_at is distinct from old.create_started_at)
 or (old.captured_at is not null and (new.captured_at,new.paid_ledger_id) is distinct from (old.captured_at,old.paid_ledger_id))
 or (old.published_at is not null and (new.published_at,new.status) is distinct from (old.published_at,old.status))
 or new.notice_revision<old.notice_revision then
 raise exception 'Advert order identity and receipts are immutable' using errcode='42501';
 end if;
 return new;
end $$;

create table private.advert_provider_events (
 id uuid primary key default gen_random_uuid(),
 provider_event_id text not null unique check(provider_event_id ~ '^evt_[A-Za-z0-9_]+$'),
 platform_id text not null check(platform_id ~ '^acct_[A-Za-z0-9_]+$'),
 event_type text not null,
 object_id text not null,
 order_id uuid,
 job_id uuid,
 event_created bigint not null check(event_created>=0),
 fingerprint text not null check(fingerprint ~ '^[a-f0-9]{64}$'),
 payload jsonb not null,
 status text not null check(status in('pending','processed','ignored','review')),
 attempts integer not null default 0 check(attempts>=0),
 next_attempt_at timestamptz not null default clock_timestamp(),
 error text check(error in('missing_binding','event_mismatch','event_order_ambiguous','late_capture','processing_failed')),
 received_at timestamptz not null default clock_timestamp(),
 processed_at timestamptz
);
create index advert_provider_events_due on private.advert_provider_events(next_attempt_at,received_at) where status='pending';
alter table private.advert_provider_events enable row level security;
create policy advert_provider_runtime on private.advert_provider_events to pitchside_api using(true) with check(true);
revoke all on private.advert_provider_events from public,anon,authenticated;
grant select,insert on private.advert_provider_events to pitchside_api;
grant update(status,attempts,next_attempt_at,error,processed_at) on private.advert_provider_events to pitchside_api;
create function private.guard_advert_provider_event() returns trigger language plpgsql set search_path='' as $$
begin
 if (new.id,new.provider_event_id,new.platform_id,new.event_type,new.object_id,new.order_id,new.job_id,new.event_created,new.fingerprint,new.payload,new.received_at)
 is distinct from (old.id,old.provider_event_id,old.platform_id,old.event_type,old.object_id,old.order_id,old.job_id,old.event_created,old.fingerprint,old.payload,old.received_at) then
 raise exception 'Advert provider event receipt is immutable' using errcode='42501';
 end if;
 return new;
end $$;
create trigger advert_provider_event_binding before update on private.advert_provider_events for each row execute function private.guard_advert_provider_event();

create function private.can_read_advert_payment_notice(eid uuid,uid uuid) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from private.outbox e join private.advert_payment_orders a on e.resource_type='advert_order' and a.id=e.resource_id
 join public.profiles p on p.id=uid where e.id=eid and uid=any(e.recipient_ids) and a.payer_id=uid
 and p.account_state='active' and p.verification_status<>'suspended'
 and ((e.event_type='advert.payment_succeeded' and a.captured_at is not null and e.metadata->>'ledger_id'=a.paid_ledger_id::text)
 or (e.event_type='advert.payment_failed' and a.captured_at is null and a.status in('pending','cancelled')
 and e.metadata->>'notice_revision'=a.notice_revision::text and a.last_event_type in('payment_intent.payment_failed','payment_intent.canceled'))))
$$;
revoke all on function private.can_read_advert_payment_notice(uuid,uuid) from public,anon,authenticated;
grant execute on function private.can_read_advert_payment_notice(uuid,uuid) to pitchside_api;

create or replace function public.can_read_notification(notification_id uuid) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from public.notifications n join private.outbox o on o.id=n.event_id join public.profiles p on p.id=n.user_id
 where n.id=notification_id and n.user_id=auth.uid() and case
 when o.resource_type='advert_order' then private.can_read_advert_payment_notice(o.id,n.user_id)
 when (o.event_type like 'finance.%' or o.event_type like 'chargeback.%' or o.event_type like 'refund.%' or o.event_type like 'payment.cancellation_%' or o.event_type='payment.late_success_review') then private.can_read_finance_notice(o.id,n.user_id)
 when o.resource_type='credential' or o.event_type='account.practitioner_registered' then private.can_read_verification_notice(o.id,n.user_id)
 when o.event_type='staff.access_changed' then private.can_read_staff_access_notice(o.id,n.user_id)
 when o.event_type='support.contact_received' then n.user_id=any(o.recipient_ids) and private.has_staff_permission(n.user_id,'support')
 when o.resource_type='bank_payout_transition' then private.can_read_bank_payout_notice(o.id,n.user_id)
 when o.event_type in('transfer.submitted','transfer.failed','payout.reversed') then private.can_read_transfer_notice(o.id,n.user_id)
 when o.event_type in('connect.ready','connect.action_required') then private.can_read_connect_notice(o.id,n.user_id)
 when o.event_type in('support.guest_message_received','support.guest_reply_sent') then private.can_read_guest_support_notice(o.id,n.user_id)
 when o.event_type='support.response_overdue' then private.can_read_support_overdue(o.id,n.user_id)
 when o.event_type in('support.case_assigned','support.case_status_changed') then private.can_read_support_notice(o.id,n.user_id)
 when o.event_type like 'ops.%' then n.user_id=any(o.recipient_ids) and p.is_admin and p.account_state='active' and p.verification_status<>'suspended'
 else true end)
$$;
