-- Writes that passed HTTP authentication before closure must still cross a
-- live-account row lock when they create personal state or fresh consent.
create or replace function private.guard_live_account_write() returns trigger
language plpgsql set search_path='' as $$
declare col text; uid uuid; state text; ids uuid[] := '{}';
begin
 if current_user <> 'pitchside_api' then return new; end if;
 -- Retained jobs can still be closed/removed by authorised operations. Never
 -- permit this exception to edit content, restore a listing, or erase an
 -- existing moderation marker. Application endpoints still check the actor.
 if tg_table_schema='public' and tg_table_name='jobs' and tg_op='UPDATE' then
  if new.status='closed'
    and (to_jsonb(new)-array['status','version','removed_at','removed_by','removal_reason'])
      = (to_jsonb(old)-array['status','version','removed_at','removed_by','removal_reason'])
    and (old.removed_at is null or
      (new.removed_at is not distinct from old.removed_at and
       new.removed_by is not distinct from old.removed_by and
       new.removal_reason is not distinct from old.removal_reason)) then
   return new;
  end if;
 end if;
 foreach col in array tg_argv loop
  uid := (to_jsonb(new)->>col)::uuid;
  if uid is not null then ids:=array_append(ids,uid); end if;
 end loop;
 for uid in select distinct x from unnest(ids) x order by x loop
  select account_state into state from public.profiles where id=uid for share;
  if state is distinct from 'active' then
   raise exception using errcode='23514',message='Account closure prevents this change';
  end if;
 end loop;
 return new;
end $$;

create trigger live_saved_job before insert or update on public.saved_jobs
 for each row execute function private.guard_live_account_write('user_id');
create trigger live_conversation_member before insert or update on public.conversation_members
 for each row execute function private.guard_live_account_write('user_id');
create trigger live_case_author before insert on public.cases
 for each row execute function private.guard_live_account_write('reporter_id');
create trigger live_case_content before update on public.cases for each row
 when (new.reporter_id is distinct from old.reporter_id or new.description is distinct from old.description or new.category is distinct from old.category)
 execute function private.guard_live_account_write('reporter_id');
create trigger live_review_author before insert on public.reviews
 for each row execute function private.guard_live_account_write('author_id');
create trigger live_review_content before update on public.reviews for each row
 when (new.author_id is distinct from old.author_id or new.body is distinct from old.body or new.rating is distinct from old.rating)
 execute function private.guard_live_account_write('author_id');
create trigger live_reschedule before insert or update on public.reschedule_requests for each row
 when (new.status in ('pending','accepted'))
 execute function private.guard_live_account_write('proposer_id');
create trigger live_payer_consent before insert or update on private.payer_requests for each row
 when (new.status in ('pending','accepted'))
 execute function private.guard_live_account_write('proposer_id','proposed_payer_id');
create trigger live_ownership_consent before insert or update on private.ownership_requests for each row
 when (new.status in ('pending','accepted'))
 execute function private.guard_live_account_write('proposer_id','target_id');
create trigger live_invitation_consent before insert or update on public.organisation_invites for each row
 when (new.status in ('pending','accepted'))
 execute function private.guard_live_account_write('inviter_id','invitee_id');
create trigger live_export before insert on private.account_exports
 for each row execute function private.guard_live_account_write('user_id');
create trigger live_deletion_intake before insert on private.deletion_requests
 for each row execute function private.guard_live_account_write('user_id');
