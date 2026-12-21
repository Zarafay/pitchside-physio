-- Only non-privileged fields from registration metadata are provisioned.
-- Profile creation and the auth account insert are atomic, including direct
-- Auth signups. Existing accounts and later metadata edits cannot replace it.
create function private.handle_pitchside_signup() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  m jsonb := new.raw_user_meta_data;
  profession text;
begin
  if m->>'pitchside_onboarding' <> 'v1' or m->>'pitchside_onboarding' is null then
    return new;
  end if;
  profession := m->>'profession';
  if profession not in ('Club organiser','Physiotherapist','Athletic therapist','Physical therapist','Sports therapist','Other practitioner','Student')
     or profession is null
     or coalesce(length(trim(m->>'full_name')),0) not between 2 and 100
     or coalesce(length(trim(m->>'county')),0) not between 2 and 60 then
    raise exception 'Invalid registration profile';
  end if;
  insert into public.profiles(id,email,full_name,profession,is_practitioner,county)
    values(new.id,lower(new.email),trim(m->>'full_name'),profession,profession<>'Club organiser',trim(m->>'county'));
  return new;
end;
$$;
revoke all on function private.handle_pitchside_signup() from public,anon,authenticated;
create trigger pitchside_signup after insert on auth.users
  for each row execute function private.handle_pitchside_signup();

create function private.handle_pitchside_email_verified() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if old.email_confirmed_at is null and new.email_confirmed_at is not null
    and exists(select 1 from public.profiles where id=new.id) then
    insert into private.outbox(event_type,resource_type,resource_id,actor_id,recipient_ids)
      values('auth.email_verified','profile',new.id,new.id,array[new.id]);
    insert into private.audit(actor_id,event,resource_id,detail)
      values(new.id,'auth.email_verified',new.id,'{}');
  end if;
  return new;
end;
$$;
revoke all on function private.handle_pitchside_email_verified() from public,anon,authenticated;
create trigger pitchside_email_verified after update of email_confirmed_at on auth.users
  for each row execute function private.handle_pitchside_email_verified();

create or replace function public.has_active_session() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from auth.sessions s join public.profiles p on p.id=s.user_id
      join auth.users u on u.id=s.user_id
    where s.id=nullif(auth.jwt()->>'session_id','')::uuid and s.user_id=auth.uid()
      and (s.not_after is null or s.not_after>now())
      and p.verification_status<>'suspended' and u.email_confirmed_at is not null
  );
$$;
