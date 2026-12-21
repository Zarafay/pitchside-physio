-- Auth owns the verified email identity. A direct Auth update must have the
-- same application effects as an update initiated through a future settings UI.
-- Do not record old/new addresses or challenge tokens in public notifications.
create function private.handle_pitchside_email_change() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if lower(old.email) is distinct from lower(new.email)
    and exists(select 1 from public.profiles where id=new.id) then
    if new.email_confirmed_at is null or coalesce(trim(new.email),'')='' then
      raise exception 'A profile email change requires a verified email identity'
        using errcode='23514';
    end if;
    update public.profiles set email=lower(new.email) where id=new.id;
    delete from auth.sessions where user_id=new.id;
    insert into private.outbox(event_type,resource_type,resource_id,actor_id,recipient_ids)
      values('auth.email_changed','profile',new.id,null,array[new.id]);
    insert into private.audit(actor_id,event,resource_id,detail)
      values(null,'auth.email_changed',new.id,'{}');
  end if;
  return new;
end;
$$;
revoke all on function private.handle_pitchside_email_change() from public,anon,authenticated,pitchside_api;
create trigger pitchside_email_change after update of email on auth.users
  for each row execute function private.handle_pitchside_email_change();

-- No silent backfill: a pre-existing mismatch needs explicit review, because
-- blindly copying an address would hide the absence of session/event evidence.
do $$ begin
  if exists(select 1 from public.profiles p join auth.users u on u.id=p.id
    where p.account_state='active' and lower(p.email) is distinct from lower(u.email)) then
    raise exception 'Review existing Auth/profile email mismatches before applying email identity synchronization';
  end if;
end $$;
