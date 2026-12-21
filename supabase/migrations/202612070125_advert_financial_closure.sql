create function private.advert_financial_holds(uid uuid) returns table(
 advert_payment_review integer,advert_refund_review integer,advert_event_review integer
) language sql stable security definer set search_path='' as $$
 select
 (select count(*)::integer from private.advert_payment_orders a where a.payer_id=uid and a.status not in('published','cancelled')),
 (select count(*)::integer from private.advert_refund_instructions r where r.payer_id=uid and r.status<>'cancelled'),
 (select count(*)::integer from private.advert_provider_events e where e.status in('pending','review') and exists(
 select 1 from private.advert_payment_orders a where a.payer_id=uid and (e.order_id=a.id or e.object_id=a.provider_object_id)))
$$;
revoke all on function private.advert_financial_holds(uuid) from public,anon,authenticated;
grant execute on function private.advert_financial_holds(uuid) to pitchside_api;

-- Application paths acquire this gate before domain/profile locks. Direct SQL
-- paths use a non-blocking acquisition: fail rather than invert lock ordering.
create function private.guard_advert_active_payer() returns trigger language plpgsql set search_path='' as $$
declare state text;
begin
 if not pg_catalog.pg_try_advisory_xact_lock_shared(pg_catalog.hashtextextended('advert-payer:'||new.payer_id::text,0)) then
  raise exception 'Advert payer closure is in progress; refresh before retrying' using errcode='40001';
 end if;
 select account_state into state from public.profiles where id=new.payer_id for share;
 if state is distinct from 'active' then
  raise exception 'New advert financial instructions require an active payer account' using errcode='23514';
 end if;
 return new;
end $$;
create trigger aa_advert_order_active_payer before insert on private.advert_payment_orders for each row execute function private.guard_advert_active_payer();
create trigger aa_advert_refund_active_payer before insert on private.advert_refund_instructions for each row execute function private.guard_advert_active_payer();

create function private.guard_advert_payer_closure() returns trigger language plpgsql set search_path='' as $$
declare holds record;
begin
 if old.account_state='active' and new.account_state<>'active' then
  if not pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended('advert-payer:'||old.id::text,0)) then
   raise exception 'Advert finance changed; refresh before closing' using errcode='40001';
  end if;
  select * into holds from private.advert_financial_holds(old.id);
  if holds.advert_payment_review+holds.advert_refund_review+holds.advert_event_review>0 then
   raise exception 'Resolve advert financial obligations before closing' using errcode='23514';
  end if;
 end if;
 return new;
end $$;
create trigger advert_payer_closure_guard before update of account_state on public.profiles for each row execute function private.guard_advert_payer_closure();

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
