alter table private.advert_provider_events
 add column first_source text not null default 'webhook' check(first_source in('webhook','provider_api')),
 add column webhook_received_at timestamptz,
 add column api_recovered_at timestamptz;
update private.advert_provider_events set webhook_received_at=received_at;
alter table private.advert_provider_events add constraint advert_event_source_receipt check(
 (first_source='webhook' and webhook_received_at is not null) or
 (first_source='provider_api' and api_recovered_at is not null));
grant update(webhook_received_at,api_recovered_at) on private.advert_provider_events to pitchside_api;
create or replace function private.guard_advert_provider_event() returns trigger language plpgsql set search_path='' as $$
begin
 if (new.id,new.provider_event_id,new.platform_id,new.event_type,new.object_id,new.order_id,new.job_id,new.event_created,new.fingerprint,new.payload,new.received_at,new.first_source)
 is distinct from (old.id,old.provider_event_id,old.platform_id,old.event_type,old.object_id,old.order_id,old.job_id,old.event_created,old.fingerprint,old.payload,old.received_at,old.first_source)
 or (old.webhook_received_at is not null and new.webhook_received_at is distinct from old.webhook_received_at)
 or (old.api_recovered_at is not null and new.api_recovered_at is distinct from old.api_recovered_at) then
 raise exception 'Advert provider event receipt is immutable' using errcode='42501';
 end if;
 return new;
end $$;
