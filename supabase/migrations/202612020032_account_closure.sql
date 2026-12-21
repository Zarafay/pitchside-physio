-- Local closure is irreversible access removal, not a claim that retained
-- transaction/support records or historical backups have been erased.
alter table public.profiles add column account_state text not null default 'active'
 check(account_state in ('active','closing','closed'));
alter table private.deletion_requests drop constraint deletion_requests_status_check;
alter table private.deletion_requests add constraint deletion_requests_status_check
 check(status in ('requested','reviewing','held','cancelled','ready','closing','closed'));
alter table private.deletion_requests add column ready_until timestamptz;
alter table private.deletion_requests add column retention_policy text;

create table private.account_closures (
 request_id uuid primary key references private.deletion_requests on delete cascade,
 user_id uuid not null unique references public.profiles,
 status text not null default 'queued' check(status in ('queued','running','failed','completed')),
 receipt_email text,
 receipt_expires_at timestamptz not null default clock_timestamp()+interval '7 days',
 attempts integer not null default 0,
 next_attempt_at timestamptz not null default clock_timestamp(),
 claim_token uuid,
 lease_expires_at timestamptz,
 storage_completed_at timestamptz,
 auth_completed_at timestamptz,
 completed_at timestamptz,
 error_code text,
 retention_report jsonb not null default '{}',
 created_at timestamptz not null default clock_timestamp()
);
create index closure_work on private.account_closures(next_attempt_at) where status in ('queued','running');
revoke all on private.account_closures from public,anon,authenticated;
grant select,insert,update on private.account_closures to pitchside_api;

-- A write that started before closure cannot repopulate the erased profile or
-- introduce a new obligation after the closure transaction owns its row lock.
create function private.guard_live_account_write() returns trigger
language plpgsql set search_path='' as $$
declare col text; uid uuid; state text;
begin
 if current_user <> 'pitchside_api' then return new; end if;
 foreach col in array tg_argv loop
  uid := (to_jsonb(new)->>col)::uuid;
  if uid is not null then
   select account_state into state from public.profiles where id=uid for share;
   if state is distinct from 'active' then
    raise exception using errcode='23514',message='Account closure prevents this change';
   end if;
  end if;
 end loop;
 return new;
end $$;
revoke all on function private.guard_live_account_write() from public,anon,authenticated;
create trigger live_profile before update on public.profiles for each row execute function private.guard_live_account_write('id');
create trigger live_job before insert or update on public.jobs for each row execute function private.guard_live_account_write('owner_id','payer_id');
create trigger live_quote before insert or update on public.quotes for each row execute function private.guard_live_account_write('practitioner_id');
create trigger live_application before insert or update on public.applications for each row execute function private.guard_live_account_write('practitioner_id');
create trigger live_membership before insert or update on public.memberships for each row execute function private.guard_live_account_write('user_id');
create trigger live_credential before insert or update on public.credentials for each row execute function private.guard_live_account_write('user_id');
create trigger live_message before insert or update on public.messages for each row execute function private.guard_live_account_write('author_id');
create trigger live_availability before insert or update on public.availability_blocks for each row execute function private.guard_live_account_write('user_id');
create trigger live_photo before insert or update on private.profile_photos for each row execute function private.guard_live_account_write('user_id');
create trigger live_device before insert or update on private.device_tokens for each row execute function private.guard_live_account_write('user_id');
create trigger live_booking before insert on public.bookings for each row execute function private.guard_live_account_write('requester_id','practitioner_id','payer_id');

create function private.freeze_closing_account(rid uuid,uid uuid) returns void
language plpgsql security definer set search_path='' as $$
begin
 if not exists(select 1 from private.deletion_requests r join private.account_closures c on c.request_id=r.id
   where r.id=rid and r.user_id=uid and r.status='closing' and c.user_id=uid) then
  raise exception 'Closure request is not committed for this account';
 end if;
 update public.profiles set account_state='closing',verification_status='suspended' where id=uid and account_state='active';
 if not found then raise exception 'Account is not active'; end if;
 -- Auth refresh tokens cascade from sessions. Ban blocks new Auth login while
 -- the idempotent server-side Auth deletion step is waiting or retrying.
 update auth.users set banned_until=clock_timestamp()+interval '100 years' where id=uid;
 delete from auth.sessions where user_id=uid;
 delete from private.account_exports where user_id=uid;
 update private.device_tokens set enabled=false where user_id=uid;
end $$;
revoke all on function private.freeze_closing_account(uuid,uuid) from public,anon,authenticated;
grant execute on function private.freeze_closing_account(uuid,uuid) to pitchside_api;

create function private.finish_account_closure(rid uuid,token uuid) returns boolean
language plpgsql security definer set search_path='' as $$
declare c private.account_closures; uid uuid; report jsonb;
begin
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
   'bookings',(select count(*) from public.bookings where uid in(requester_id,practitioner_id,payer_id)),
   'jobs',(select count(*) from public.jobs where owner_id=uid or payer_id=uid),
   'payments',(select count(*) from public.payments where payer_id=uid),
   'cases',(select count(*) from public.cases where reporter_id=uid),
   'notice','Structured transaction records, historical job/case text, security/provider audit and backups require retention review. Closure is not complete erasure.');
 delete from public.credentials where user_id=uid;
 delete from private.profile_photos where user_id=uid;
 delete from private.account_exports where user_id=uid;
 delete from private.device_tokens where user_id=uid;
 delete from public.availability_blocks where user_id=uid;
 delete from public.saved_jobs where user_id=uid;
 delete from public.memberships where user_id=uid;
 delete from public.conversation_members where user_id=uid;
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
 delete from private.deliveries where user_id=uid or notification_id in(select id from public.notifications where user_id=uid);
 delete from public.notifications where user_id=uid;
 update private.outbox set recipient_ids=array_remove(recipient_ids,uid) where uid=any(recipient_ids);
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
