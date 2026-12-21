-- Runtime can lock and validate an opted-in route without permission to edit it.
create function private.current_smtp_route(p_notification uuid,p_user uuid,p_recipient text,p_scope text)
returns boolean language plpgsql security definer set search_path='' as $$
declare matched uuid;
begin
 select r.user_id into matched from private.smtp_routes r
 join public.notifications n on n.id=p_notification and n.user_id=r.user_id
 join private.outbox e on e.id=n.event_id
 where r.user_id=p_user and r.enabled and r.recipient=lower(p_recipient)
 and r.provider_scope=p_scope and e.event_type=any(r.event_types)
 and e.created_at>=r.enabled_after for share of r;
 return matched is not null;
end $$;
revoke all on function private.current_smtp_route(uuid,uuid,text,text) from public,anon,authenticated;
grant execute on function private.current_smtp_route(uuid,uuid,text,text) to pitchside_api;
