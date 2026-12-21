alter table private.advert_payment_orders add column advert_title text not null default 'Advert period' check(length(advert_title) between 1 and 300);
create index advert_orders_payer_history on private.advert_payment_orders(payer_id,created_at desc,id desc);
create index advert_event_order_history on private.advert_provider_events(order_id,received_at desc,id desc);
create index advert_event_object_history on private.advert_provider_events(object_id,received_at desc,id desc);
create or replace function private.guard_advert_order_binding() returns trigger language plpgsql set search_path='' as $$
begin
 if (new.id,new.job_id,new.payer_id,new.target_cycle,new.job_version,new.amount,new.currency,new.duration_days,new.policy_version,new.requested_application_deadline,new.provider,new.platform_id,new.created_at,new.advert_title)
 is distinct from (old.id,old.job_id,old.payer_id,old.target_cycle,old.job_version,old.amount,old.currency,old.duration_days,old.policy_version,old.requested_application_deadline,old.provider,old.platform_id,old.created_at,old.advert_title)
 or (old.provider_object_id is not null and new.provider_object_id is distinct from old.provider_object_id)
 or (old.create_started_at is not null and new.create_started_at is distinct from old.create_started_at)
 or (old.captured_at is not null and (new.captured_at,new.paid_ledger_id) is distinct from (old.captured_at,old.paid_ledger_id))
 or (old.published_at is not null and (new.published_at,new.status) is distinct from (old.published_at,old.status))
 or new.notice_revision<old.notice_revision then
 raise exception 'Advert order identity and receipts are immutable' using errcode='42501';
 end if;
 return new;
end $$;
-- Stable payer receipt destinations survive removal and management changes.
update public.notifications n set href='/advert-payments/'||o.resource_id::text
 from private.outbox o where o.id=n.event_id and o.resource_type='advert_order';
update public.notifications n set href='/finance?tab=advert_events&q='||o.resource_id::text
 from private.outbox o where o.id=n.event_id and o.resource_type='advert_provider_event';
