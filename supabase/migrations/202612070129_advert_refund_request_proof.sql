-- Bind unknown refunds only to their authenticated original creation request.
alter table private.advert_refund_events add column request_id text check(request_id ~ '^req_[A-Za-z0-9_]+$');
alter table private.advert_refund_events add column idempotency_key text check(length(idempotency_key)<=255);
alter table private.advert_refund_events drop constraint advert_refund_events_error_check;
alter table private.advert_refund_events add constraint advert_refund_events_error_check check(error in('missing_execution','missing_binding','event_mismatch','response_mismatch','terminal_conflict','processing_failed'));
create or replace function private.guard_advert_refund_event() returns trigger language plpgsql set search_path='' as $$
begin
 if (new.id,new.provider_event_id,new.platform_id,new.event_type,new.event_created,new.object_id,new.intent_id,new.instruction_id,new.order_id,new.fingerprint,new.payload,new.received_at,new.first_source,new.request_id,new.idempotency_key)
  is distinct from(old.id,old.provider_event_id,old.platform_id,old.event_type,old.event_created,old.object_id,old.intent_id,old.instruction_id,old.order_id,old.fingerprint,old.payload,old.received_at,old.first_source,old.request_id,old.idempotency_key)
 then raise exception 'Refund event evidence is immutable' using errcode='42501'; end if;
 if new.observation_id is not null and not exists(select 1 from private.advert_refund_observations o where o.id=new.observation_id and o.platform_id=new.platform_id and o.refund_id=new.object_id) then
 raise exception 'Refund event observation mismatch' using errcode='23514'; end if;
 return new;
end $$;

create or replace function private.guard_advert_refund_observation() returns trigger language plpgsql set search_path='' as $$
declare r private.advert_refund_instructions; e private.advert_refund_executions; attempt private.advert_refund_attempts; ev private.advert_refund_events;
begin
 select * into r from private.advert_refund_instructions where id=new.instruction_id;
 select * into e from private.advert_refund_executions where instruction_id=new.instruction_id;
 if new.attempt_id is not null then
  select * into attempt from private.advert_refund_attempts where id=new.attempt_id;
  if attempt.instruction_id is distinct from new.instruction_id then raise exception 'Refund observation attempt mismatch' using errcode='23514'; end if;
 else
  select * into ev from private.advert_refund_events where id=new.event_id;
  if ev.id is null or ev.status<>'pending' or
   (new.platform_id,new.refund_id,new.intent_id,new.amount,new.currency,new.provider_status,new.provider_created,new.metadata_instruction,new.metadata_order)
   is distinct from (ev.platform_id,ev.payload->>'id',ev.payload->>'payment_intent',(ev.payload->>'amount')::integer,ev.payload->>'currency',ev.payload->>'status',(ev.payload->>'created')::bigint,(ev.payload->'metadata'->>'advert_refund_instruction_id')::uuid,(ev.payload->'metadata'->>'advert_order_id')::uuid)
  then raise exception 'Refund webhook observation mismatch' using errcode='23514'; end if;
  if new.valid and e.provider_refund_id is null and
   (ev.event_type <> 'refund.created' or ev.request_id is null or ev.idempotency_key is distinct from 'pitchside:advert-refund:'||r.id::text)
  then raise exception 'Refund creation request proof required' using errcode='23514'; end if;
 end if;
 if new.valid and (new.refund_id is null or new.refund_id !~ '^re_[A-Za-z0-9_]+$'
  or (new.platform_id,new.intent_id,new.amount,new.currency,new.metadata_instruction,new.metadata_order) is distinct from(r.platform_id,r.object_id,r.amount,r.currency,r.id,r.order_id)
  or new.provider_status is null or new.provider_status not in('pending','requires_action','succeeded','failed','canceled')
  or new.provider_created is null or new.provider_created<extract(epoch from e.first_started_at)-300 or new.provider_created>extract(epoch from clock_timestamp())+300
  or (e.provider_refund_id is not null and new.refund_id<>e.provider_refund_id))
 then raise exception 'Refund observation binding mismatch' using errcode='23514'; end if;
 return new;
end $$;

