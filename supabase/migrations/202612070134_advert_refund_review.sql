-- A GET-only finance reconciliation releases only observed managed evidence.
-- The original instruction, provider receipts and any paid ledger stay intact.
create table private.advert_refund_review_resolutions (
 id uuid primary key default gen_random_uuid(),
 command_id uuid not null unique,
 order_id uuid not null references private.advert_payment_orders,
 instruction_id uuid not null references private.advert_refund_instructions,
 event_id uuid not null references private.advert_refund_events,
 prior_revision integer not null check(prior_revision>0),
 request_fingerprint text not null check(request_fingerprint ~ '^[a-f0-9]{64}$'),
 provider_payload jsonb not null,
 evidence_fingerprint text not null,
 reviewed_events jsonb not null,
 original_execution jsonb not null,
 original_events jsonb not null,
 outcome text not null check(outcome in('pending','requires_action','succeeded','failed','canceled')),
 actor_id uuid not null,
 auth_session_id uuid not null,
 reason text not null check(length(reason) between 10 and 500),
 transaction_id text not null,
 created_at timestamptz not null default clock_timestamp()
);
create index advert_refund_resolution_history on private.advert_refund_review_resolutions(order_id,created_at desc,id);
alter table private.advert_refund_review_resolutions enable row level security;
create policy runtime on private.advert_refund_review_resolutions to pitchside_api using(true) with check(true);
revoke all on private.advert_refund_review_resolutions from public,anon,authenticated;
grant select,insert on private.advert_refund_review_resolutions to pitchside_api;

create function private.guard_advert_refund_review() returns trigger language plpgsql set search_path='' as $$
declare r private.advert_refund_instructions; x private.advert_refund_executions; e private.advert_refund_events; observed jsonb; originals jsonb; n integer;
begin
 if tg_op<>'INSERT' then raise exception 'Refund review receipt is immutable' using errcode='42501'; end if;
 select * into r from private.advert_refund_instructions where id=new.instruction_id;
 select * into e from private.advert_refund_events where id=new.event_id;
 perform id from private.advert_refund_events where platform_id=r.platform_id and (instruction_id=r.id or object_id=e.object_id) order by id for update;
 perform id from private.advert_payment_orders where id=r.order_id for update;
 select * into r from private.advert_refund_instructions where id=new.instruction_id for update;
 select * into x from private.advert_refund_executions where instruction_id=r.id for update;
 perform 1 from public.profiles where id=new.actor_id for share;
 if not private.has_staff_permission(new.actor_id,'finance') or not exists(select 1 from private.active_auth_session(new.auth_session_id,new.actor_id) s where s.aal='aal2' and s.factor_status='verified') then
  raise exception 'Current finance verification required' using errcode='42501'; end if;
 if r.id is null or x.instruction_id is null or r.order_id is distinct from new.order_id or r.status<>'queued' or x.revision<>new.prior_revision
  or (x.claim_token is not null and x.lease_until>clock_timestamp()) then raise exception 'Refund execution changed' using errcode='23514'; end if;
 if e.id is null or e.status='ignored' or (e.platform_id,e.intent_id,e.instruction_id,e.order_id)
   is distinct from(r.platform_id,r.object_id,r.id,r.order_id)
  or e.payload is distinct from new.provider_payload or e.payload->>'object'<>'refund'
  or e.payload->>'id' is distinct from e.object_id
  or (e.payload->>'amount')::integer is distinct from r.amount or e.payload->>'currency' is distinct from r.currency
  or e.payload->>'payment_intent' is distinct from r.object_id
  or e.payload->'metadata'->>'advert_refund_instruction_id' is distinct from r.id::text
  or e.payload->'metadata'->>'advert_order_id' is distinct from r.order_id::text
  or e.payload->>'status' is distinct from new.outcome
  or (e.payload->>'created')::bigint is null or (e.payload->>'created')::bigint<extract(epoch from x.first_started_at)-300
  or (e.payload->>'created')::bigint>extract(epoch from clock_timestamp())+300
  or (x.provider_refund_id is not null and x.provider_refund_id<>e.object_id)
  or (x.ledger_id is not null and new.outcome<>'succeeded')
  or (x.status in('succeeded','failed','canceled') and x.status<>new.outcome)
 then raise exception 'Refund review identity or outcome mismatch' using errcode='23514'; end if;
 if x.provider_refund_id is null and (e.event_type<>'refund.created' or e.request_id is null or e.idempotency_key is distinct from 'pitchside:advert-refund:'||r.id::text
  or e.event_created<extract(epoch from x.first_started_at)-300 or e.event_created>extract(epoch from x.first_started_at)+23*3600+300
  or (e.payload->>'created')::bigint>extract(epoch from x.first_started_at)+23*3600+300)
 then raise exception 'Original refund creation proof required' using errcode='23514'; end if;
 if exists(select 1 from private.advert_refund_events v where v.platform_id=r.platform_id and (v.instruction_id=r.id or v.object_id=e.object_id) and (
  (v.object_id,v.intent_id,v.instruction_id,v.order_id) is distinct from(e.object_id,r.object_id,r.id,r.order_id)
  or v.payload->>'id' is distinct from e.object_id or v.payload->>'payment_intent' is distinct from r.object_id
  or (v.payload->>'amount')::integer is distinct from r.amount or v.payload->>'currency' is distinct from r.currency
  or v.payload->'metadata'->>'advert_refund_instruction_id' is distinct from r.id::text
  or v.payload->'metadata'->>'advert_order_id' is distinct from r.order_id::text
  or v.payload->>'status' is null or v.payload->>'status' not in('pending','requires_action','succeeded','failed','canceled')
  or (v.payload->>'created')::bigint is distinct from (e.payload->>'created')::bigint
  or v.event_created>e.event_created or v.event_created<extract(epoch from x.first_started_at)-300
  or v.event_created>extract(epoch from clock_timestamp())+300
  or (v.event_type='refund.failed' and v.payload->>'status'<>'failed')))
 then raise exception 'Conflicting or newer refund evidence remains' using errcode='23514'; end if;
 select count(*)::integer,jsonb_agg(jsonb_build_object('id',v.id,'status',v.status,'error',v.error,'attempts',v.attempts,'observation_id',v.observation_id,'fingerprint',v.fingerprint) order by v.id),
 jsonb_agg(jsonb_build_object('id',v.id,'status',v.status,'error',v.error,'attempts',v.attempts,'observation_id',v.observation_id,'fingerprint',v.fingerprint,'processed_at',v.processed_at,'received_at',v.received_at) order by v.id)
 into n,observed,originals from private.advert_refund_events v where v.platform_id=r.platform_id and (v.instruction_id=r.id or v.object_id=e.object_id);
 if n>100 or n=0 or observed is distinct from new.reviewed_events or (x.status<>'review' and not exists(select 1 from jsonb_array_elements(observed) v where v->>'status'='review')) then
 raise exception 'Refund review snapshot changed or not held' using errcode='23514'; end if;
 new.original_events:=originals;
 new.original_execution:=jsonb_build_object('revision',x.revision,'status',x.status,'hold_reason',x.hold_reason,'provider_refund_id',x.provider_refund_id,'ledger_id',x.ledger_id,'claim_token',x.claim_token,'lease_until',x.lease_until);
 new.evidence_fingerprint:=encode(pg_catalog.sha256(convert_to(jsonb_build_object('event_fingerprint',e.fingerprint,'refund',new.provider_payload)::text,'UTF8')),'hex');
 new.transaction_id:=pg_current_xact_id()::text;
 new.created_at:=clock_timestamp();
 return new;
end $$;
create trigger advert_refund_review_guard before insert or update on private.advert_refund_review_resolutions for each row execute function private.guard_advert_refund_review();

create function private.apply_advert_refund_review() returns trigger language plpgsql security definer set search_path='' as $$
begin
 update private.advert_refund_events set status='ignored',error=null,processed_at=clock_timestamp()
 where id in(select (v->>'id')::uuid from jsonb_array_elements(new.reviewed_events) v) and status='review' and id<>new.event_id;
 update private.advert_refund_events set status='pending',error=null,next_attempt_at=clock_timestamp() where id=new.event_id;
 update private.advert_refund_executions set hold_reason=null,revision=revision+case when hold_reason is not null then 1 else 0 end,updated_at=clock_timestamp()
 where instruction_id=new.instruction_id and status='review';
 return new;
end $$;
revoke all on function private.apply_advert_refund_review() from public,anon,authenticated,pitchside_api;
create trigger advert_refund_review_apply after insert on private.advert_refund_review_resolutions for each row execute function private.apply_advert_refund_review();

create function private.guard_advert_refund_review_release() returns trigger language plpgsql set search_path='' as $$
begin
 if current_user='pitchside_api' and old.status='review' then
  if tg_table_name='advert_refund_events' then
   if new.status<>'review' and not exists(select 1 from private.advert_refund_review_resolutions r where r.transaction_id=pg_current_xact_id()::text and exists(select 1 from jsonb_array_elements(r.reviewed_events) v where v->>'id'=old.id::text)) then
    raise exception 'Audited refund review required' using errcode='42501'; end if;
  elsif (new.status,new.hold_reason) is distinct from(old.status,old.hold_reason) and (new.status<>'review' or new.hold_reason is null) and not exists(select 1 from private.advert_refund_review_resolutions r where r.instruction_id=old.instruction_id and r.transaction_id=pg_current_xact_id()::text) then
   raise exception 'Audited refund review required' using errcode='42501';
  end if;
 end if;
 return new;
end $$;
create trigger advert_refund_event_review_release before update on private.advert_refund_events for each row execute function private.guard_advert_refund_review_release();
create trigger advert_refund_execution_review_release before update on private.advert_refund_executions for each row execute function private.guard_advert_refund_review_release();

create function private.verify_advert_refund_review_completion() returns trigger language plpgsql set search_path='' as $$
begin
 if not exists(select 1 from private.advert_refund_events e join private.advert_refund_observations o on o.id=e.observation_id
  join private.advert_refund_executions x on x.instruction_id=new.instruction_id
  where e.id=new.event_id and e.status='processed' and o.valid and o.instruction_id=new.instruction_id
  and o.refund_id=e.object_id and o.provider_status=new.outcome and x.status=new.outcome and x.hold_reason is null
  and x.provider_refund_id=e.object_id and (new.outcome<>'succeeded' or x.ledger_id is not null)) then
  raise exception 'Refund review must complete verified settlement atomically' using errcode='23514'; end if;
 return null;
end $$;
create constraint trigger advert_refund_review_complete after insert on private.advert_refund_review_resolutions deferrable initially deferred for each row execute function private.verify_advert_refund_review_completion();

CREATE OR REPLACE FUNCTION private.can_read_finance_notice(eid uuid, uid uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
 select exists(select 1 from private.outbox e join public.profiles p on p.id=uid
 where e.id=eid and uid=any(e.recipient_ids) and p.account_state='active' and p.verification_status<>'suspended'
 and (e.resource_type<>'advert_refund_event' or (e.event_type='finance.reconciliation_mismatch' and exists(select 1 from private.advert_refund_events re where re.id=e.resource_id and re.status='review' and e.metadata->>'reason'=re.error)))
 and (e.resource_type<>'advert_provider_event' or e.event_type<>'finance.reconciliation_mismatch' or exists(select 1 from private.advert_provider_events pe where pe.id=e.resource_id and pe.status='review' and e.metadata->>'reason'=pe.error))
 and (e.resource_type<>'advert_review_resolution' or exists(select 1 from private.advert_review_resolutions r where r.id=e.resource_id and e.event_type='finance.advert_review_resolved' and e.metadata->>'advert_order_id'=r.order_id::text))
 and (e.resource_type<>'advert_creation_reconciliation' or exists(select 1 from private.advert_creation_reconciliations r join private.advert_payment_orders a on a.id=r.order_id
 where r.id=e.resource_id and e.event_type='finance.advert_creation_reconciled' and e.metadata->>'advert_order_id'=r.order_id::text and a.platform_id=r.platform_id and a.provider_object_id=r.object_id))
 and (e.resource_type<>'advert_refund_recovery_run' or exists(select 1 from private.advert_refund_recovery_runs r where r.id=e.resource_id
 and e.metadata->>'advert_refund_scan_id'=r.id::text and e.metadata->>'recovery_retry_count'=r.retry_count::text
 and ((e.event_type='finance.reconciliation_mismatch' and r.status in('failed','review'))
 or (e.event_type='finance.recovery_retried' and r.status in('pending','running'))
 or (e.event_type='finance.recovery_resumed' and r.status='succeeded'))))
 and (e.resource_type<>'advert_recovery_run' or exists(select 1 from private.advert_recovery_runs r where r.id=e.resource_id
 and e.metadata->>'advert_scan_id'=r.id::text and e.metadata->>'recovery_retry_count'=r.retry_count::text
 and ((e.event_type='finance.reconciliation_mismatch' and r.status in('failed','review'))
 or (e.event_type='finance.recovery_retried' and r.status in('pending','running'))
 or (e.event_type='finance.recovery_resumed' and r.status='succeeded'))))
 and (e.resource_type<>'advert_refund_review_resolution' or exists(select 1 from private.advert_refund_review_resolutions r where r.id=e.resource_id and e.event_type='finance.advert_refund_review_resolved' and e.metadata->>'advert_order_id'=r.order_id::text))
 and (private.has_staff_permission(uid,'finance') or (
 e.event_type in('refund.requested','refund.processing','refund.succeeded','refund.failed','payment.cancellation_confirmed','payment.late_success_review')
 and e.resource_type='booking' and exists(select 1 from public.bookings b where b.id=e.resource_id and b.payer_id=uid))))
$function$
;
CREATE OR REPLACE FUNCTION private.finish_account_closure(rid uuid, token uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare c private.account_closures; uid uuid; report jsonb;
begin
 -- Fanout locks outbox rows before inserting notifications (whose FK takes a
 -- profile key-share lock). Match that order before locking this profile.
 select user_id into uid from private.account_closures where request_id=rid;
 perform id from private.outbox where uid=any(recipient_ids)
   order by created_at,id for update;
 select * into c from private.account_closures where request_id=rid and claim_token=token
   and status='running' and lease_expires_at>clock_timestamp() for update;
 if not found or c.auth_completed_at is null or c.storage_completed_at is null then return false; end if;
 uid:=c.user_id;
 perform 1 from public.profiles where id=uid and account_state='closing' for update;
 if not found then raise exception 'Account closure state changed'; end if;
 if not exists(select 1 from auth.users where id=uid and deleted_at is not null) then
  raise exception 'Auth deletion is not verified';
 end if;
 report:=jsonb_build_object('policy','local-provisional-v1','policy_approved_for_launch',false,
   'review_required',true,'retention_until',null,
   'unexpired_email_security_notices',(select count(*) from private.email_change_notices where user_id=uid and former_email is not null and expires_at>clock_timestamp()),
   'bookings',(select count(*) from public.bookings where uid in(requester_id,practitioner_id,payer_id)),
   'jobs',(select count(*) from public.jobs where owner_id=uid or payer_id=uid),
   'payments',(select count(*) from public.payments where payer_id=uid),
   'advert_payment_orders',(select count(*) from private.advert_payment_orders where payer_id=uid),
   'advert_refund_instructions',(select count(*) from private.advert_refund_instructions where payer_id=uid or actor_id=uid or cancelled_by=uid),
   'advert_refund_decisions',(select count(*) from private.advert_refund_decisions d join private.advert_refund_instructions r on r.id=d.instruction_id where r.payer_id=uid or d.actor_id=uid),
   'advert_provider_events',(select count(*) from private.advert_provider_events e where exists(select 1 from private.advert_payment_orders a where a.payer_id=uid and (e.order_id=a.id or e.object_id=a.provider_object_id))),
   'advert_refund_executions',(select count(*) from private.advert_refund_executions x join private.advert_refund_instructions r on r.id=x.instruction_id where r.payer_id=uid),
   'advert_refund_attempts',(select count(*) from private.advert_refund_attempts x join private.advert_refund_instructions r on r.id=x.instruction_id where r.payer_id=uid or x.actor_id=uid),
   'advert_refund_observations',(select count(*) from private.advert_refund_observations x join private.advert_refund_instructions r on r.id=x.instruction_id where r.payer_id=uid),
   'advert_refund_events',(select count(*) from private.advert_refund_events e where exists(select 1 from private.advert_payment_orders a where a.payer_id=uid and a.platform_id=e.platform_id and (e.order_id=a.id or e.intent_id=a.provider_object_id))),
   'advert_refund_reclassifications',(select count(*) from private.advert_refund_reclassifications r join private.advert_payment_orders a on a.id=r.order_id where a.payer_id=uid),
   'advert_refund_review_resolutions',(select count(*) from private.advert_refund_review_resolutions r join private.advert_payment_orders a on a.id=r.order_id where a.payer_id=uid or r.actor_id=uid),
   'advert_financial_retention','Original capture/publication receipts, refund instructions, decision reasons and provider evidence remain for financial reconciliation and retention review. No retention duration is approved for launch.',

   'cases',(select count(*) from public.cases where reporter_id=uid),
   'support_cases',(select count(*) from private.support_cases where requester_id=uid or assigned_to=uid),
   'support_audit_entries',(select count(*) from private.support_case_transitions t where t.actor_id=uid or t.assigned_to=uid or exists(select 1 from private.support_cases s where s.id=t.case_id and s.requester_id=uid)),
   'guest_reply_receipts',(select count(*) from private.guest_support_messages where author_kind='staff' and author_id=uid),
   'guest_reply_texts_removed',(select count(*) from private.guest_support_messages where author_kind='staff' and author_id=uid and content_removed_at is null),
   'guest_email_review_receipts',(select count(*) from private.guest_mail_operations where actor_id=uid),
   'guest_retention','Staff guest reply text and body hashes are removed. Reply identifiers and email recovery audit/reasons are retained for review. Guest enquiries and mailbox access are not linked by account email.',
   'support_retention','Case status and staff audit are retained for review. Authored chat text is removed. Guest enquiries are not linked by email.',
   'notice','Structured transaction records, historical job/case text, security/provider audit and backups require retention review. Closure is not complete erasure.');
 delete from public.credentials where user_id=uid;
 delete from private.profile_photos where user_id=uid;
 delete from private.account_exports where user_id=uid;
 delete from private.device_tokens where user_id=uid;
 delete from public.availability_blocks where user_id=uid;
 delete from public.saved_jobs where user_id=uid;
 delete from public.memberships where user_id=uid;
 delete from public.conversation_members where user_id=uid;
 update private.guest_support_messages set body='[Reply removed: account closed]',request_hash=null,content_removed_at=clock_timestamp() where author_kind='staff' and author_id=uid and content_removed_at is null;
 update public.messages set body='[Message removed: account closed]',status=case when status='pending' then 'rejected' else status end where author_id=uid;
 update public.quotes set message='',anonymous_label='Closed practitioner' where practitioner_id=uid;
 update public.applications set rates='',availability='',message='' where practitioner_id=uid;
 update public.reviews set body='[Review removed: account closed]',status='rejected' where author_id=uid;
 update public.jobs set contact_name='',contact_phone='' where owner_id=uid;
 update public.organisation_invites set status=case when status='pending' then 'revoked' else status end,
   invitee_email=case when invitee_id=uid or lower(invitee_email)=lower(c.receipt_email) then uid||'@closed.invalid' else invitee_email end
   where invitee_id=uid or inviter_id=uid or lower(invitee_email)=lower(c.receipt_email);
 update private.ownership_requests set status='revoked',responded_at=clock_timestamp() where status='pending' and uid in(proposer_id,target_id);
 update private.payer_requests set status='cancelled',responded_at=clock_timestamp() where status='pending' and uid in(proposer_id,proposed_payer_id,previous_payer_id);
 -- A closure must not silence a pending notice to the former verified mailbox.
 -- Only this generic, destination-verified security purpose survives; ordinary
 -- inbox/push/current-address deliveries are removed as before.
 delete from private.deliveries d where (d.user_id=uid or d.notification_id in(select id from public.notifications where user_id=uid))
   and not(d.delivery_role='former_email' and exists(
     select 1 from public.notifications n join private.email_change_notices r on r.event_id=n.event_id
     where n.id=d.notification_id and r.user_id=uid and r.former_email is not null and r.expires_at>clock_timestamp()));
 delete from public.notifications n where n.user_id=uid and not exists(
   select 1 from private.deliveries d where d.notification_id=n.id and d.delivery_role='former_email');
 update private.outbox o set recipient_ids=array_remove(recipient_ids,uid) where uid=any(o.recipient_ids)
   and not(o.event_type='auth.email_changed' and exists(
     select 1 from private.email_change_notices r where r.event_id=o.id and r.user_id=uid
       and r.former_email is not null and r.expires_at>clock_timestamp()));
 update public.profiles set full_name='Closed account',email=uid||'@closed.invalid',profession='Closed account',
   is_admin=false,is_practitioner=false,county='',bio='',experience_years=0,sports='{}',preferred_counties='{}',minimum_fee=0,
   notifications='{}',account_state='closed',verification_status='suspended' where id=uid;
 update private.deletion_requests set status='closed',version=version+1,updated_at=clock_timestamp(),public_note='',internal_note='' where id=rid;
 update private.account_closures set status='completed',completed_at=clock_timestamp(),retention_report=report,
   claim_token=null,lease_expires_at=null,error_code=null where request_id=rid;
 return true;
end $function$
;
