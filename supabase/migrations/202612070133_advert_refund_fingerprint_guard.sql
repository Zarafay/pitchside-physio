-- Use the built-in digest without expanding runtime access to the extension schema.
create or replace function private.guard_advert_refund_reclassification() returns trigger language plpgsql set search_path='' as $$
declare e private.advert_refund_events; m jsonb; matches integer;
begin
 if tg_op='UPDATE' then raise exception 'Refund reclassification receipt is immutable' using errcode='42501'; end if;
 select * into e from private.advert_refund_events where id=new.event_id for update;
 if e.id is null or e.status<>'ignored' or e.payload is distinct from jsonb_build_object('id',e.object_id)
 or e.processed_at is null or e.attempts<>0 or e.observation_id is not null
 or e.intent_id is not null or e.instruction_id is not null or e.order_id is not null or e.request_id is not null or e.idempotency_key is not null
 or encode(pg_catalog.sha256(convert_to(new.fingerprint_material,'UTF8')),'hex') is distinct from e.fingerprint
 then raise exception 'Original ignored refund fingerprint required' using errcode='23514'; end if;
 m:=new.fingerprint_material::jsonb;
 if m is distinct from jsonb_build_object('type',e.event_type,'created',e.event_created,'payload',m->'payload','managed',false,'request_id',m->'request_id','idempotency_key',m->'idempotency_key')
 or m->'payload' is distinct from jsonb_build_object('id',e.object_id,'object','refund','payment_intent',m->'payload'->'payment_intent','amount',m->'payload'->'amount','currency',m->'payload'->'currency','status',m->'payload'->'status','created',m->'payload'->'created','metadata',jsonb_build_object('advert_refund_instruction_id',null,'advert_order_id',null))
 then raise exception 'Only the original normalized unmanaged refund can be recovered' using errcode='23514'; end if;
 -- A new provider mapping can make an earlier ignored event attributable.
 -- Never attach ambiguous PI/refund mappings to whichever order was found first.
 select count(*) into matches from private.advert_payment_orders a where a.platform_id=e.platform_id
 and (a.provider_object_id=m->'payload'->>'payment_intent' or exists(select 1 from private.advert_refund_instructions i join private.advert_refund_executions x on x.instruction_id=i.id where i.order_id=a.id and x.provider_refund_id=e.object_id));
 perform 1 from private.advert_payment_orders a where a.id=new.order_id and a.platform_id=e.platform_id
 and (a.provider_object_id=m->'payload'->>'payment_intent' or exists(select 1 from private.advert_refund_instructions i join private.advert_refund_executions x on x.instruction_id=i.id where i.order_id=a.id and x.provider_refund_id=e.object_id)) for share;
 if not found or matches<>1 then raise exception 'Refund recovery requires one matching advert account and object' using errcode='23514'; end if;
 new.original_payload:=e.payload;
 new.original_processed_at:=e.processed_at;
 new.created_at:=clock_timestamp();
 return new;
end $$;
