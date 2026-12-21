create function private.read_own_staff_invitations(actor uuid,sid uuid,requested_page integer) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare total integer; page integer; items jsonb;
begin
 if requested_page is null or requested_page not between 1 and 10000 then raise exception 'Invalid invitation page' using errcode='23514'; end if;
 if not exists(select 1 from private.active_auth_session(sid,actor)) or not exists(select 1 from public.profiles p join auth.users a on a.id=p.id where p.id=actor and p.account_state='active' and p.verification_status<>'suspended' and a.email_confirmed_at is not null and lower(a.email)=lower(p.email)) then raise exception 'Current verified account required' using errcode='42501'; end if;
 select count(*) into total from private.staff_invitations i join public.profiles p on p.id=actor where i.email=lower(p.email) and(i.invitee_id is null or i.invitee_id=actor);
 page:=least(requested_page,greatest(1,ceil(total/25.0)::integer));
 select coalesce(jsonb_agg(x.item order by x.created_at desc,x.id desc),'[]') into items from(
 select i.id,i.created_at,jsonb_build_object('id',i.id,'permissions',i.permissions,'revision',i.revision,'created_at',i.created_at,'expires_at',i.expires_at,'inviter_name',p.full_name,
 'status',case when i.status='pending' and i.expires_at<=clock_timestamp() then 'expired' when i.status='pending' and not(p.is_admin and p.account_state='active' and p.verification_status<>'suspended' and a.email_confirmed_at is not null) then 'unavailable' else i.status end) item
 from private.staff_invitations i join public.profiles p on p.id=i.inviter_id join auth.users a on a.id=p.id join public.profiles recipient on recipient.id=actor
 where lower(recipient.email)=i.email and(i.invitee_id is null or i.invitee_id=actor)
 order by i.created_at desc,i.id desc limit 25 offset (page-1)*25) x;
 return jsonb_build_object('items',items,'total',total,'page',page,'page_size',25);
end $$;
revoke all on function private.read_own_staff_invitations(uuid,uuid,integer) from public,anon,authenticated,service_role,supabase_auth_admin;
grant execute on function private.read_own_staff_invitations(uuid,uuid,integer) to pitchside_api;
drop function private.read_own_staff_invitations(uuid,uuid);
