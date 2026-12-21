create table private.advert_refund_reclassifications (
 event_id uuid primary key references private.advert_refund_events,
 order_id uuid not null references private.advert_payment_orders,
 source text not null check(source in('webhook','provider_api')),
 fingerprint_material text not null check(octet_length(fingerprint_material)<=8192),
 original_payload jsonb not null,
 original_processed_at timestamptz not null,
 created_at timestamptz not null default clock_timestamp()
);
create index advert_refund_reclassification_order on private.advert_refund_reclassifications(order_id,created_at,event_id);
alter table private.advert_refund_reclassifications enable row level security;
create policy runtime on private.advert_refund_reclassifications to pitchside_api using(true) with check(true);
revoke all on private.advert_refund_reclassifications from public,anon,authenticated;
grant select,insert on private.advert_refund_reclassifications to pitchside_api;

create function private.guard_advert_refund_reclassification() returns trigger language plpgsql set search_path='' as $$
declare e private.advert_refund_events; m jsonb; matches integer;
begin
 if tg_op='UPDATE' then raise exception 'Refund reclassification receipt is immutable' using errcode='42501'; end if;
 select * into e from private.advert_refund_events where id=new.event_id for update;
 if e.id is null or e.status<>'ignored' or e.payload is distinct from jsonb_build_object('id',e.object_id)
 or e.processed_at is null or e.attempts<>0 or e.observation_id is not null
 or e.intent_id is not null or e.instruction_id is not null or e.order_id is not null or e.request_id is not null or e.idempotency_key is not null
 or encode(extensions.digest(convert_to(new.fingerprint_material,'UTF8'),'sha256'),'hex') is distinct from e.fingerprint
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
create trigger advert_refund_reclassification_guard before insert or update on private.advert_refund_reclassifications for each row execute function private.guard_advert_refund_reclassification();

create or replace function private.guard_advert_refund_event() returns trigger language plpgsql set search_path='' as $$
declare r private.advert_refund_reclassifications; m jsonb; hydration boolean:=false;
begin
 if old.status='ignored' and new.status<>'ignored' then
  select * into r from private.advert_refund_reclassifications where event_id=old.id;
  m:=r.fingerprint_material::jsonb;
  hydration:=r.event_id is not null and new.status='pending' and new.attempts=0 and new.error is null and new.processed_at is null and new.observation_id is null
   and new.payload=m->'payload' and new.intent_id is not distinct from m->'payload'->>'payment_intent'
   and new.instruction_id is null and new.order_id=r.order_id
   and new.request_id is not distinct from m->>'request_id' and new.idempotency_key is not distinct from m->>'idempotency_key';
  if not coalesce(hydration,false) then raise exception 'Verified refund reclassification receipt required' using errcode='42501'; end if;
 end if;
 if (new.id,new.provider_event_id,new.platform_id,new.event_type,new.event_created,new.object_id,new.fingerprint,new.received_at,new.first_source)
  is distinct from(old.id,old.provider_event_id,old.platform_id,old.event_type,old.event_created,old.object_id,old.fingerprint,old.received_at,old.first_source)
 or (not coalesce(hydration,false) and (new.intent_id,new.instruction_id,new.order_id,new.payload,new.request_id,new.idempotency_key) is distinct from(old.intent_id,old.instruction_id,old.order_id,old.payload,old.request_id,old.idempotency_key))
 then raise exception 'Refund event evidence is immutable' using errcode='42501'; end if;
 if (old.webhook_received_at is not null and new.webhook_received_at is distinct from old.webhook_received_at)
 or (old.api_recovered_at is not null and new.api_recovered_at is distinct from old.api_recovered_at)
 then raise exception 'Refund receipt provenance is immutable' using errcode='42501'; end if;
 if new.observation_id is not null and not exists(select 1 from private.advert_refund_observations o where o.id=new.observation_id and o.platform_id=new.platform_id and o.refund_id=new.object_id) then
 raise exception 'Refund event observation mismatch' using errcode='23514'; end if;
 return new;
end $$;

create function private.apply_advert_refund_reclassification() returns trigger language plpgsql security definer set search_path='' as $$
declare m jsonb:=new.fingerprint_material::jsonb;
begin
 update private.advert_refund_events set payload=m->'payload',intent_id=m->'payload'->>'payment_intent',order_id=new.order_id,
 request_id=m->>'request_id',idempotency_key=m->>'idempotency_key',status='pending',error=null,processed_at=null,next_attempt_at=clock_timestamp()
 where id=new.event_id;
 insert into private.audit(actor_id,event,resource_id,detail) values(null,'advert.refund_event_reclassified',new.event_id,jsonb_build_object('advert_order_id',new.order_id,'source',new.source,'original_status','ignored'));
 return new;
end $$;
revoke all on function private.apply_advert_refund_reclassification() from public,anon,authenticated,pitchside_api;
create trigger advert_refund_reclassification_apply after insert on private.advert_refund_reclassifications for each row execute function private.apply_advert_refund_reclassification();

create or replace function private.finish_account_closure(rid uuid,token uuid) returns boolean
language plpgsql security definer set search_path='' as $$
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
end $$;
revoke all on function private.finish_account_closure(uuid,uuid) from public,anon,authenticated;
grant execute on function private.finish_account_closure(uuid,uuid) to pitchside_api;
