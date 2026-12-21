-- A registration alert represents the first verified practitioner account,
-- independently of subsequent email-proof revocation/reverification.
create table private.practitioner_registrations (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  registered_at timestamptz not null default now()
);
revoke all on private.practitioner_registrations from public,anon,authenticated;

-- Existing verified accounts are a baseline, not new registrations to replay.
insert into private.practitioner_registrations(user_id,registered_at)
select p.id,p.created_at from public.profiles p join auth.users u on u.id=p.id
where p.is_practitioner and u.email_confirmed_at is not null;

create function private.notify_practitioner_registration() returns trigger
language plpgsql security definer set search_path='' as $$
declare registered uuid;
begin
  if new.email_confirmed_at is null then return new; end if;
  insert into private.practitioner_registrations(user_id)
    select p.id from public.profiles p where p.id=new.id and p.is_practitioner
      and p.verification_status<>'suspended'
    on conflict do nothing returning user_id into registered;
  if registered is null then return new; end if;
  insert into private.outbox(event_type,resource_type,resource_id,actor_id,recipient_ids)
    values('account.practitioner_registered','profile',new.id,new.id,
      array(select p.id from public.profiles p join auth.users u on u.id=p.id
        where p.is_admin and p.verification_status<>'suspended'
          and u.email_confirmed_at is not null and p.id<>new.id));
  insert into private.audit(actor_id,event,resource_id,detail)
    values(new.id,'account.practitioner_registered',new.id,'{}');
  return new;
end;
$$;
revoke all on function private.notify_practitioner_registration() from public,anon,authenticated;
-- AFTER triggers run in name order: profile provisioning precedes this trigger.
create trigger pitchside_verified_practitioner after insert or update of email_confirmed_at on auth.users
  for each row execute function private.notify_practitioner_registration();

-- Boolean-only Auth projection for dispatch; never exposes Auth secrets.
create function private.registration_notice_allowed(subject uuid,recipient uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select exists (
    select 1 from private.practitioner_registrations r
      join public.profiles p on p.id=r.user_id join auth.users u on u.id=p.id
      join public.profiles a on a.id=recipient join auth.users au on au.id=a.id
    where r.user_id=subject and p.is_practitioner and p.verification_status<>'suspended'
      and u.email_confirmed_at is not null and a.is_admin
      and a.verification_status<>'suspended' and au.email_confirmed_at is not null
      and a.id<>p.id
  );
$$;
revoke all on function private.registration_notice_allowed(uuid,uuid) from public,anon,authenticated;
grant execute on function private.registration_notice_allowed(uuid,uuid) to pitchside_api;
