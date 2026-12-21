-- Account closure removes authored content, retaining explicitly declared audit tombstones.
alter table private.guest_support_messages add column content_removed_at timestamptz;
alter table private.guest_support_messages alter column request_hash drop not null;
alter table private.guest_support_messages add constraint guest_reply_content_state check(
 (content_removed_at is null and request_hash is not null) or
 (content_removed_at is not null and author_kind='staff' and request_hash is null and body='[Reply removed: account closed]')
);
create index guest_support_message_author on private.guest_support_messages(author_id,created_at,id) where author_kind='staff';
create index guest_mail_operations_actor on private.guest_mail_operations(actor_id,created_at,request_id);
create trigger live_guest_reply before insert on private.guest_support_messages
 for each row execute function private.guard_live_account_write('author_id');
create trigger live_guest_mail_review before insert on private.guest_mail_operations
 for each row execute function private.guard_live_account_write('actor_id');
-- Upgrade existing closed accounts too; do not associate guest rows by matching email.
update private.guest_support_messages m set body='[Reply removed: account closed]',request_hash=null,content_removed_at=clock_timestamp()
 where m.author_kind='staff' and exists(select 1 from public.profiles p where p.id=m.author_id and p.account_state='closed');

create or replace function private.can_read_guest_support_notice(event_id uuid,reader_id uuid) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from private.outbox e join private.guest_support_messages m on m.event_id=e.id and m.id=e.resource_id
 join private.support_cases c on c.id=m.case_id join public.profiles p on p.id=$2
 where m.content_removed_at is null and e.id=$1 and e.resource_type='support_guest_message' and e.metadata->>'case_id'=c.id::text and e.actor_id is not distinct from m.author_id
 and ((e.event_type='support.guest_message_received' and m.author_kind='guest') or(e.event_type='support.guest_reply_sent' and m.author_kind='staff'))
 and $2=any(e.recipient_ids) and p.is_admin and p.account_state='active' and p.verification_status<>'suspended')
$$;
revoke all on function private.can_read_guest_support_notice(uuid,uuid) from public,anon,authenticated;
grant execute on function private.can_read_guest_support_notice(uuid,uuid) to pitchside_api;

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
