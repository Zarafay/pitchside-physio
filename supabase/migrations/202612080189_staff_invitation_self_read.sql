create function private.read_own_staff_invitations(actor uuid,sid uuid) returns setof jsonb
language sql stable security definer set search_path='' as $$
 select jsonb_build_object('id',i.id,'permissions',i.permissions,'revision',i.revision,'created_at',i.created_at,'expires_at',i.expires_at,'inviter_name',p.full_name,
 'status',case when i.status='pending' and i.expires_at<=clock_timestamp() then 'expired' when i.status='pending' and not(p.is_admin and p.account_state='active' and p.verification_status<>'suspended') then 'unavailable' else i.status end)
 from private.staff_invitations i join public.profiles p on p.id=i.inviter_id join auth.users a on a.id=actor join public.profiles recipient on recipient.id=actor
 where exists(select 1 from private.active_auth_session(sid,actor))
 and recipient.account_state='active' and recipient.verification_status<>'suspended'
 and a.email_confirmed_at is not null and lower(a.email)=i.email and lower(recipient.email)=i.email
 and (i.invitee_id is null or i.invitee_id=actor)
 order by i.created_at desc,i.id desc limit 100
$$;
revoke all on function private.read_own_staff_invitations(uuid,uuid) from public,anon,authenticated,service_role,supabase_auth_admin;
grant execute on function private.read_own_staff_invitations(uuid,uuid) to pitchside_api;
