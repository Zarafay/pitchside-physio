-- PostgreSQL row locking requires UPDATE privilege, which the runtime must not
-- receive on private destinations. Expose only this read-and-lock operation.
create function private.lock_former_email_notice(eid uuid,uid uuid)
returns table(former_email text,expires_at timestamptz)
language sql security definer set search_path='' as $$
 select c.former_email,c.expires_at
 from private.email_change_notices c join private.outbox e on e.id=c.event_id
 where c.event_id=eid and c.user_id=uid and e.event_type='auth.email_changed'
   and e.resource_type='profile' and e.resource_id=uid
   and c.former_email is not null and c.purged_at is null
 for share of c;
$$;
revoke all on function private.lock_former_email_notice(uuid,uuid) from public,anon,authenticated;
grant execute on function private.lock_former_email_notice(uuid,uuid) to pitchside_api;
