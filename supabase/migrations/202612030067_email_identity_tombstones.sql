-- Auth soft deletion rewrites the email to a provider tombstone. That is not
-- a newly verified destination and must not replace the application's closure
-- receipt address or create an email-change notification. Account closure owns
-- profile anonymization and its own committed completion event.
create or replace function private.handle_pitchside_email_change() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.deleted_at is not null then return new; end if;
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
