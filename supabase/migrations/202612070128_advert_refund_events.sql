create table private.advert_refund_events (
 id uuid primary key default gen_random_uuid(),
 provider_event_id text not null unique,
 platform_id text not null,
 event_type text not null check(event_type in('refund.created','refund.updated','refund.failed')),
 event_created bigint not null check(event_created>=0),
 object_id text not null,
 intent_id text,
 instruction_id uuid,
 order_id uuid,
 fingerprint text not null check(length(fingerprint)=64),
 payload jsonb not null,
 status text not null check(status in('pending','processed','review','ignored')),
 attempts integer not null default 0 check(attempts>=0),
 next_attempt_at timestamptz not null default clock_timestamp(),
 error text check(error in('missing_execution','event_mismatch','response_mismatch','terminal_conflict','processing_failed')),
 received_at timestamptz not null default clock_timestamp(),
 processed_at timestamptz,
 observation_id uuid references private.advert_refund_observations,
 first_source text not null default 'webhook' check(first_source in('webhook','provider_api'))
);
create index advert_refund_events_due on private.advert_refund_events(next_attempt_at,received_at,id) where status='pending';
create index advert_refund_events_order on private.advert_refund_events(order_id,received_at desc,id);
create index advert_refund_events_intent on private.advert_refund_events(platform_id,intent_id,received_at desc,id);
create index advert_refund_events_object on private.advert_refund_events(platform_id,object_id);
alter table private.advert_refund_events enable row level security;
create policy runtime on private.advert_refund_events to pitchside_api using(true) with check(true);
revoke all on private.advert_refund_events from public,anon,authenticated;
grant select,insert on private.advert_refund_events to pitchside_api;
grant update(status,attempts,next_attempt_at,error,processed_at,observation_id) on private.advert_refund_events to pitchside_api;
create function private.guard_advert_refund_event() returns trigger language plpgsql set search_path='' as $$
begin
 if (new.id,new.provider_event_id,new.platform_id,new.event_type,new.event_created,new.object_id,new.intent_id,new.instruction_id,new.order_id,new.fingerprint,new.payload,new.received_at,new.first_source)
  is distinct from(old.id,old.provider_event_id,old.platform_id,old.event_type,old.event_created,old.object_id,old.intent_id,old.instruction_id,old.order_id,old.fingerprint,old.payload,old.received_at,old.first_source)
 then raise exception 'Refund event evidence is immutable' using errcode='42501'; end if;
 if new.observation_id is not null and not exists(select 1 from private.advert_refund_observations o where o.id=new.observation_id and o.platform_id=new.platform_id and o.refund_id=new.object_id) then
 raise exception 'Refund event observation mismatch' using errcode='23514'; end if;
 return new;
end $$;
create trigger advert_refund_event_guard before update on private.advert_refund_events for each row execute function private.guard_advert_refund_event();

alter table private.advert_refund_observations alter column attempt_id drop not null;
alter table private.advert_refund_observations add column event_id uuid references private.advert_refund_events;
alter table private.advert_refund_observations add constraint advert_refund_observation_source check((attempt_id is null)<>(event_id is null));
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
 end if;
 if new.valid and (new.refund_id is null or new.refund_id !~ '^re_[A-Za-z0-9_]+$'
  or (new.platform_id,new.intent_id,new.amount,new.currency,new.metadata_instruction,new.metadata_order) is distinct from(r.platform_id,r.object_id,r.amount,r.currency,r.id,r.order_id)
  or new.provider_status is null or new.provider_status not in('pending','requires_action','succeeded','failed','canceled')
  or new.provider_created is null or new.provider_created<extract(epoch from e.first_started_at)-300 or new.provider_created>extract(epoch from clock_timestamp())+300
  or (e.provider_refund_id is not null and new.refund_id<>e.provider_refund_id))
 then raise exception 'Refund observation binding mismatch' using errcode='23514'; end if;
 return new;
end $$;

-- Holds are checked both before reserving another refund and before sending it.
create function private.advert_refund_event_hold(oid uuid) returns boolean language sql stable set search_path='' as $$
 select exists(select 1 from private.advert_payment_orders a join private.advert_refund_events e on e.platform_id=a.platform_id
 and (e.order_id=a.id or e.intent_id=a.provider_object_id or exists(select 1 from private.advert_refund_instructions r where r.order_id=a.id and r.id=e.instruction_id))
 where a.id=oid and e.status in('pending','review'))
$$;
revoke all on function private.advert_refund_event_hold(uuid) from public,anon,authenticated;
grant execute on function private.advert_refund_event_hold(uuid) to pitchside_api;
create function private.guard_advert_refund_event_hold() returns trigger language plpgsql set search_path='' as $$
begin
 perform 1 from private.advert_payment_orders where id=new.order_id for update;
 if private.advert_refund_event_hold(new.order_id) then raise exception 'Reconcile provider refund evidence before a new instruction' using errcode='23514'; end if;
 return new;
end $$;
create trigger aa_advert_refund_event_hold before insert on private.advert_refund_instructions for each row execute function private.guard_advert_refund_event_hold();
create or replace function private.advert_financial_holds(uid uuid) returns table(
 advert_payment_review integer,advert_refund_review integer,advert_event_review integer
) language sql stable security definer set search_path='' as $$
 select
 (select count(*)::integer from private.advert_payment_orders a where a.payer_id=uid and a.status not in('published','cancelled')),
 (select count(*)::integer from private.advert_refund_instructions r left join private.advert_refund_executions x on x.instruction_id=r.id where r.payer_id=uid and r.status<>'cancelled' and not(coalesce(x.status in('failed','canceled'),false) or coalesce((x.status='succeeded' and x.ledger_id is not null),false))),
 (select count(*)::integer from private.advert_provider_events e where e.status in('pending','review') and exists(
 select 1 from private.advert_payment_orders a where a.payer_id=uid and (e.order_id=a.id or e.object_id=a.provider_object_id))) + (select count(*)::integer from private.advert_refund_events e where e.status in('pending','review') and exists(select 1 from private.advert_payment_orders a where a.payer_id=uid and a.platform_id=e.platform_id and (e.order_id=a.id or e.intent_id=a.provider_object_id or exists(select 1 from private.advert_refund_instructions r where r.order_id=a.id and r.id=e.instruction_id))))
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
   'advert_refund_events',(select count(*) from private.advert_refund_events e where exists(select 1 from private.advert_payment_orders a where a.payer_id=uid and a.platform_id=e.platform_id and (e.order_id=a.id or e.intent_id=a.provider_object_id))),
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
create or replace function private.can_read_finance_notice(eid uuid,uid uuid) returns boolean
language sql stable security definer set search_path='' as $$
 select exists(select 1 from private.outbox e join public.profiles p on p.id=uid
 where e.id=eid and uid=any(e.recipient_ids) and p.account_state='active' and p.verification_status<>'suspended'
 and (e.resource_type<>'advert_refund_event' or (e.event_type='finance.reconciliation_mismatch' and exists(select 1 from private.advert_refund_events re where re.id=e.resource_id and re.status='review' and e.metadata->>'reason'=re.error)))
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
