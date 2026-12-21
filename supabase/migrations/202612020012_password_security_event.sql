-- The Auth transaction owns the security event, audit and revocation. An API
-- process exit after Auth commits cannot leave a changed password without its
-- notification intent. Direct Auth/admin changes follow the same boundary.
create function private.handle_pitchside_password_change() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if old.encrypted_password is distinct from new.encrypted_password
    and exists(select 1 from public.profiles where id=new.id) then
    -- Refresh tokens and MFA assurance claims cascade from these sessions.
    -- Verified MFA factors themselves remain intact.
    delete from auth.sessions where user_id=new.id;
    insert into private.outbox(event_type,resource_type,resource_id,actor_id,recipient_ids)
      values('auth.password_changed','profile',new.id,new.id,array[new.id]);
    insert into private.audit(actor_id,event,resource_id,detail)
      values(new.id,'auth.password_changed',new.id,'{}');
  end if;
  return new;
end;
$$;
revoke all on function private.handle_pitchside_password_change() from public,anon,authenticated;
create trigger pitchside_password_change after update of encrypted_password on auth.users
  for each row execute function private.handle_pitchside_password_change();
