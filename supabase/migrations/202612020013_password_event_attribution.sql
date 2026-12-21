-- A password can also be changed by a trusted Auth administrator. The Auth
-- table trigger cannot establish that caller's identity, so record the affected
-- account as resource/recipient without falsely attributing it as the actor.
create or replace function private.handle_pitchside_password_change() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if old.encrypted_password is distinct from new.encrypted_password
    and exists(select 1 from public.profiles where id=new.id) then
    delete from auth.sessions where user_id=new.id;
    insert into private.outbox(event_type,resource_type,resource_id,actor_id,recipient_ids)
      values('auth.password_changed','profile',new.id,null,array[new.id]);
    insert into private.audit(actor_id,event,resource_id,detail)
      values(null,'auth.password_changed',new.id,'{}');
  end if;
  return new;
end;
$$;
