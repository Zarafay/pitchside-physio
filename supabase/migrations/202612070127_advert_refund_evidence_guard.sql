-- Provider states and binding must refer to durable validated evidence.
alter table private.advert_refund_executions add constraint advert_refund_success_receipt check(status<>'succeeded' or ledger_id is not null);
create or replace function private.guard_advert_refund_execution() returns trigger language plpgsql set search_path='' as $$
declare r private.advert_refund_instructions; p public.payments;
begin
 select * into r from private.advert_refund_instructions where id=new.instruction_id for update;
 if r.status<>'queued' or new.platform_id<>r.platform_id then raise exception 'Refund instruction is unavailable' using errcode='23514'; end if;
 if tg_op='INSERT' then
  if new.status<>'dispatching' or new.revision<>1 or new.provider_refund_id is not null or new.ledger_id is not null or new.claim_token is null
  then raise exception 'Invalid initial refund execution' using errcode='23514'; end if;
 else
  if (new.instruction_id,new.platform_id,new.first_started_at) is distinct from (old.instruction_id,old.platform_id,old.first_started_at)
   or (old.provider_refund_id is not null and new.provider_refund_id is distinct from old.provider_refund_id)
   or (old.ledger_id is not null and new.ledger_id is distinct from old.ledger_id)
   or new.revision<>(old.revision+(case when (new.status,new.hold_reason) is distinct from(old.status,old.hold_reason) then 1 else 0 end))
   or (old.status in('succeeded','failed','canceled') and new.status not in(old.status,'review'))
  then raise exception 'Refund execution identity or phase is immutable' using errcode='42501'; end if;
 end if;
 if new.provider_refund_id is not null and not exists(select 1 from private.advert_refund_observations o where o.instruction_id=new.instruction_id and o.valid and o.refund_id=new.provider_refund_id and o.platform_id=new.platform_id) then
  raise exception 'Provider refund binding requires verified evidence' using errcode='23514'; end if;
 if new.status in('pending','requires_action','succeeded','failed','canceled') and not exists(select 1 from private.advert_refund_observations o where o.instruction_id=new.instruction_id and o.valid and o.refund_id=new.provider_refund_id and o.provider_status=new.status) then
  raise exception 'Provider refund phase requires verified evidence' using errcode='23514'; end if;
 if (tg_op='INSERT' or new.claim_token is distinct from old.claim_token) and new.claim_token is not null and
  (new.lease_until<=clock_timestamp() or new.lease_until>clock_timestamp()+interval '95 seconds') then
  raise exception 'Invalid refund claim lifetime' using errcode='23514'; end if;
 if new.ledger_id is not null then
  select * into p from public.payments where id=new.ledger_id;
  if p.id is null or p.booking_id is not null or (p.job_id,p.payer_id,p.kind,p.amount,p.status,p.provider,p.idempotency_key)
    is distinct from (r.job_id,r.payer_id,'refund'::text,r.amount,'paid'::text,'stripe_test'::text,'pitchside:advert-refund-ledger:'||r.id::text)
   then raise exception 'Refund ledger binding mismatch' using errcode='23514'; end if;
 end if;
 return new;
end $$;
