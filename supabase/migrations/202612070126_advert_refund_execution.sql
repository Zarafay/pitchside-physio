-- Human instructions remain immutable. Provider execution and observations have
-- separate identities; only authenticated provider evidence settles the ledger.
create table private.advert_refund_executions (
 instruction_id uuid primary key references private.advert_refund_instructions,
 status text not null check(status in('dispatching','uncertain','pending','requires_action','succeeded','failed','canceled','review')),
 revision integer not null default 1 check(revision>0),
 first_started_at timestamptz not null default clock_timestamp(),
 updated_at timestamptz not null default clock_timestamp(),
 claim_token uuid,
 lease_until timestamptz,
 platform_id text not null,
 provider_refund_id text,
 ledger_id uuid unique references public.payments,
 hold_reason text check(hold_reason in('response_uncertain','response_mismatch','idempotency_window_expired','terminal_conflict','authority_changed')),
 check((claim_token is null)=(lease_until is null)),
 check(ledger_id is null or status in('succeeded','review')),
 unique(platform_id,provider_refund_id)
);
create table private.advert_refund_attempts (
 id uuid primary key,
 instruction_id uuid not null references private.advert_refund_executions,
 actor_id uuid not null references public.profiles,
 auth_session_id uuid not null,
 operation text not null check(operation in('create','retrieve')),
 created_at timestamptz not null default clock_timestamp()
);
create table private.advert_refund_observations (
 id uuid primary key default gen_random_uuid(),
 instruction_id uuid not null references private.advert_refund_executions,
 attempt_id uuid not null references private.advert_refund_attempts,
 fingerprint text not null check(length(fingerprint)=64),
 platform_id text not null,
 refund_id text,
 intent_id text,
 amount integer,
 currency text,
 provider_status text,
 provider_created bigint,
 metadata_instruction uuid,
 metadata_order uuid,
 valid boolean not null,
 created_at timestamptz not null default clock_timestamp(),
 unique(instruction_id,fingerprint)
);
create index advert_refund_observation_history on private.advert_refund_observations(instruction_id,created_at desc,id);
create index advert_refund_attempt_history on private.advert_refund_attempts(instruction_id,created_at desc,id);
create index advert_refund_execution_work on private.advert_refund_executions(status,updated_at,instruction_id);
DO $$ declare t text; begin
 foreach t in array array['advert_refund_executions','advert_refund_attempts','advert_refund_observations'] loop
 execute format('alter table private.%I enable row level security',t);
 execute format('create policy runtime on private.%I to pitchside_api using(true) with check(true)',t);
 execute format('revoke all on private.%I from public,anon,authenticated',t);
 execute format('grant select,insert on private.%I to pitchside_api',t);
 end loop;
end $$;
grant update(status,revision,updated_at,claim_token,lease_until,provider_refund_id,ledger_id,hold_reason) on private.advert_refund_executions to pitchside_api;

create function private.guard_advert_refund_execution() returns trigger language plpgsql set search_path='' as $$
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
 if new.ledger_id is not null then
  select * into p from public.payments where id=new.ledger_id;
  if p.id is null or p.booking_id is not null or (p.job_id,p.payer_id,p.kind,p.amount,p.status,p.provider,p.idempotency_key)
    is distinct from (r.job_id,r.payer_id,'refund'::text,r.amount,'paid'::text,'stripe_test'::text,'pitchside:advert-refund-ledger:'||r.id::text)
   then raise exception 'Refund ledger binding mismatch' using errcode='23514'; end if;
 end if;
 return new;
end $$;
create trigger advert_refund_execution_guard before insert or update on private.advert_refund_executions for each row execute function private.guard_advert_refund_execution();
create function private.guard_advert_refund_attempt() returns trigger language plpgsql set search_path='' as $$
declare e private.advert_refund_executions;
begin
 select * into e from private.advert_refund_executions where instruction_id=new.instruction_id;
 perform 1 from public.profiles where id=new.actor_id for share;
 if e.claim_token is distinct from new.id or e.lease_until<=clock_timestamp()
  or not private.has_staff_permission(new.actor_id,'finance') or not exists(select 1 from private.active_auth_session(new.auth_session_id,new.actor_id) s where s.aal='aal2' and s.factor_status='verified')
  or (new.operation='create' and (e.provider_refund_id is not null or e.first_started_at<=clock_timestamp()-interval '23 hours'))
  or (new.operation='retrieve' and e.provider_refund_id is null)
 then raise exception 'Current finance authority and refund claim required' using errcode='42501'; end if;
 return new;
end $$;
create trigger advert_refund_attempt_guard before insert on private.advert_refund_attempts for each row execute function private.guard_advert_refund_attempt();
create trigger advert_refund_attempt_immutable before update on private.advert_refund_attempts for each row execute function private.immutable_advert_refund_decision();
create trigger advert_refund_observation_immutable before update on private.advert_refund_observations for each row execute function private.immutable_advert_refund_decision();
create function private.guard_advert_refund_observation() returns trigger language plpgsql set search_path='' as $$
declare r private.advert_refund_instructions; e private.advert_refund_executions; attempt private.advert_refund_attempts;
begin
 select * into r from private.advert_refund_instructions where id=new.instruction_id;
 select * into e from private.advert_refund_executions where instruction_id=new.instruction_id;
 select * into attempt from private.advert_refund_attempts where id=new.attempt_id;
 if attempt.instruction_id is distinct from new.instruction_id then raise exception 'Refund observation attempt mismatch' using errcode='23514'; end if;
 if new.valid and (new.refund_id is null or new.refund_id !~ '^re_[A-Za-z0-9_]+$'
  or (new.platform_id,new.intent_id,new.amount,new.currency,new.metadata_instruction,new.metadata_order) is distinct from(r.platform_id,r.object_id,r.amount,r.currency,r.id,r.order_id)
  or new.provider_status is null or new.provider_status not in('pending','requires_action','succeeded','failed','canceled')
  or new.provider_created is null or new.provider_created<extract(epoch from e.first_started_at)-300 or new.provider_created>extract(epoch from clock_timestamp())+300
  or (e.provider_refund_id is not null and new.refund_id<>e.provider_refund_id))
 then raise exception 'Refund observation binding mismatch' using errcode='23514'; end if;
 return new;
end $$;
create trigger advert_refund_observation_guard before insert on private.advert_refund_observations for each row execute function private.guard_advert_refund_observation();
create function private.guard_advert_refund_ledger() returns trigger language plpgsql set search_path='' as $$
declare r private.advert_refund_instructions; cap integer; spent integer;
begin
 if tg_op<>'INSERT' then
  if old.idempotency_key like 'pitchside:advert-refund-ledger:%' and current_user='pitchside_api' then raise exception 'Refund ledger is immutable' using errcode='42501'; end if;
  if tg_op='DELETE' then return old; end if;
  if new.idempotency_key like 'pitchside:advert-refund-ledger:%' then raise exception 'Refund ledger is insert only' using errcode='42501'; end if;
  return new;
 end if;
 if new.idempotency_key not like 'pitchside:advert-refund-ledger:%' then return new; end if;
 select * into r from private.advert_refund_instructions where 'pitchside:advert-refund-ledger:'||id::text=new.idempotency_key;
 select amount into cap from private.advert_payment_orders where id=r.order_id for update;
 select coalesce(sum(p.amount),0)::integer into spent from public.payments p join private.advert_refund_instructions i on p.idempotency_key='pitchside:advert-refund-ledger:'||i.id::text where i.order_id=r.order_id and p.idempotency_key<>new.idempotency_key;
 if spent+new.amount>cap then raise exception 'Refund exceeds original capture' using errcode='23514'; end if;

 if r.id is null or new.booking_id is not null or (new.job_id,new.payer_id,new.amount,new.kind,new.status,new.provider) is distinct from(r.job_id,r.payer_id,r.amount,'refund'::text,'paid'::text,'stripe_test'::text)
  or not exists(select 1 from private.advert_refund_observations o where o.instruction_id=r.id and o.valid and o.provider_status='succeeded')
 then raise exception 'Verified refund observation required for ledger' using errcode='23514'; end if;
 return new;
end $$;
create trigger advert_refund_ledger_guard before insert or update or delete on public.payments for each row execute function private.guard_advert_refund_ledger();
-- Any started execution is no longer an unsent instruction.
create function private.guard_advert_refund_cancellation() returns trigger language plpgsql set search_path='' as $$
begin
 if exists(select 1 from private.advert_refund_executions where instruction_id=old.id) then
 raise exception 'Provider execution started; unsent cancellation unavailable' using errcode='23514'; end if;
 return new;
end $$;
create trigger aa_advert_refund_cancellation before update on private.advert_refund_instructions for each row execute function private.guard_advert_refund_cancellation();

create function private.require_advert_refund_attempt() returns trigger language plpgsql set search_path='' as $$
begin
 if new.claim_token is not null and not exists(select 1 from private.advert_refund_attempts where id=new.claim_token and instruction_id=new.instruction_id) then
 raise exception 'Refund claim requires an authorized attempt' using errcode='23514'; end if;
 return null;
end $$;
create constraint trigger advert_refund_claim_attempt after insert or update on private.advert_refund_executions deferrable initially deferred for each row execute function private.require_advert_refund_attempt();

create function private.advert_refund_consumed(oid uuid) returns integer language sql stable set search_path='' as $$
 select coalesce(sum(r.amount),0)::integer from private.advert_refund_instructions r left join private.advert_refund_executions e on e.instruction_id=r.id
 where r.order_id=oid and r.status='queued' and (e.status is null or e.status not in('failed','canceled') or e.ledger_id is not null)
$$;
revoke all on function private.advert_refund_consumed(uuid) from public,anon,authenticated;
grant execute on function private.advert_refund_consumed(uuid) to pitchside_api;
create or replace function private.guard_advert_refund_instruction() returns trigger language plpgsql set search_path='' as $$
declare a private.advert_payment_orders; p public.payments; remaining integer; actor uuid; session_id uuid;
begin
 select * into a from private.advert_payment_orders where id=new.order_id for update;
 if tg_op='INSERT' then
  select * into p from public.payments where id=a.paid_ledger_id;
  if a.captured_at is null or a.provider_object_id is null or p.id is null
   or (new.job_id,new.payer_id,new.capture_ledger_id,new.platform_id,new.object_id,new.currency)
      is distinct from (a.job_id,a.payer_id,a.paid_ledger_id,a.platform_id,a.provider_object_id,a.currency)
   or (p.job_id,p.payer_id,p.amount,p.kind,p.status,p.provider)
      is distinct from (a.job_id,a.payer_id,a.amount,'advert'::text,'paid'::text,'stripe_test'::text)
   or p.booking_id is not null or new.status<>'queued' or new.revision<>1 then
   raise exception 'Verified advert capture is required' using errcode='23514';
  end if;
  select a.amount-private.advert_refund_consumed(a.id) into remaining;
  if new.expected_remaining<>remaining or new.amount>remaining then
   raise exception 'Advert refundable amount changed' using errcode='23514';
  end if;
  actor:=new.actor_id;session_id:=new.auth_session_id;
 else
  if (new.id,new.order_id,new.job_id,new.payer_id,new.capture_ledger_id,new.platform_id,new.object_id,new.amount,new.currency,new.expected_remaining,new.reason,new.actor_id,new.auth_session_id,new.created_at)
   is distinct from (old.id,old.order_id,old.job_id,old.payer_id,old.capture_ledger_id,old.platform_id,old.object_id,old.amount,old.currency,old.expected_remaining,old.reason,old.actor_id,old.auth_session_id,old.created_at)
   or old.status<>'queued' or new.status<>'cancelled' or new.revision<>old.revision+1 then
   raise exception 'Advert refund decision is immutable' using errcode='42501';
  end if;
  actor:=new.cancelled_by;session_id:=new.cancel_session_id;
 end if;
 perform 1 from public.profiles where id=actor for share;
 if not private.has_staff_permission(actor,'finance') or not exists(
  select 1 from private.active_auth_session(session_id,actor) s where s.aal='aal2' and s.factor_status='verified'
 ) then raise exception 'Current finance MFA required' using errcode='42501'; end if;
 return new;
end $$;
create or replace function private.can_read_advert_payment_notice(eid uuid,uid uuid) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from private.outbox e join private.advert_payment_orders a on e.resource_type='advert_order' and a.id=e.resource_id
 join public.profiles p on p.id=uid where e.id=eid and uid=any(e.recipient_ids)
 and p.account_state='active' and p.verification_status<>'suspended'
 and ((a.payer_id=uid and e.event_type='advert.payment_succeeded' and a.captured_at is not null and e.metadata->>'ledger_id'=a.paid_ledger_id::text)
 or (a.payer_id=uid and e.event_type='advert.payment_failed' and a.captured_at is null and a.status in('pending','cancelled')
 and e.metadata->>'notice_revision'=a.notice_revision::text and a.last_event_type in('payment_intent.payment_failed','payment_intent.canceled'))
 or (e.event_type='advert.refund_updated' and (a.payer_id=uid or private.has_staff_permission(uid,'finance')) and exists(
 select 1 from private.advert_refund_instructions r where r.order_id=a.id and r.id::text=e.metadata->>'refund_instruction_id'
 and ((e.metadata->>'refund_execution' is distinct from 'true' and not exists(select 1 from private.advert_refund_executions x where x.instruction_id=r.id) and r.revision::text=e.metadata->>'refund_revision' and r.status=e.metadata->>'refund_status')
 or (e.metadata->>'refund_execution'='true' and exists(select 1 from private.advert_refund_executions x where x.instruction_id=r.id and x.revision::text=e.metadata->>'refund_revision' and x.status=e.metadata->>'refund_status')))))))
$$;
create or replace function private.advert_financial_holds(uid uuid) returns table(
 advert_payment_review integer,advert_refund_review integer,advert_event_review integer
) language sql stable security definer set search_path='' as $$
 select
 (select count(*)::integer from private.advert_payment_orders a where a.payer_id=uid and a.status not in('published','cancelled')),
 (select count(*)::integer from private.advert_refund_instructions r left join private.advert_refund_executions x on x.instruction_id=r.id where r.payer_id=uid and r.status<>'cancelled' and not(coalesce(x.status in('failed','canceled'),false) or coalesce((x.status='succeeded' and x.ledger_id is not null),false))),
 (select count(*)::integer from private.advert_provider_events e where e.status in('pending','review') and exists(
 select 1 from private.advert_payment_orders a where a.payer_id=uid and (e.order_id=a.id or e.object_id=a.provider_object_id)))
$$;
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
