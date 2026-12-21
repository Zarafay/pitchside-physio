-- Delegated staff must satisfy the same JWT + live MFA boundary as full admins.
create or replace function public.has_active_session() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from auth.sessions s join public.profiles p on p.id=s.user_id
      join auth.users u on u.id=s.user_id
      left join auth.mfa_factors f on f.id=s.factor_id and f.user_id=s.user_id
    where s.id=nullif(auth.jwt()->>'session_id','')::uuid and s.user_id=auth.uid()
      and (s.not_after is null or s.not_after>now())
      and p.account_state='active' and p.verification_status<>'suspended' and u.email_confirmed_at is not null
      and (not (p.is_admin or exists(select 1 from private.staff_access a where a.user_id=p.id and cardinality(a.permissions)>0)) or (auth.jwt()->>'aal'='aal2' and s.aal='aal2' and f.status='verified'))
  );
$$;

-- Administrative grants also require an email-confirmed Auth identity.
create or replace function private.change_staff_access(target uuid, actor uuid, session_id uuid, expected_revision integer, requested_permissions text[], change_reason text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare current_revision integer; prior_permissions text[]; receipt uuid; next_revision integer;
begin
 perform 1 from public.profiles where id in(target,actor) order by id for update;
 if not exists(select 1 from public.profiles p join auth.sessions s on s.user_id=p.id
 join auth.mfa_factors f on f.id=s.factor_id and f.user_id=p.id
 join auth.users a on a.id=p.id and a.email_confirmed_at is not null
 where p.id=actor and p.is_admin and p.account_state='active' and p.verification_status<>'suspended'
 and s.id=session_id and s.aal='aal2' and f.status='verified'
 and(s.not_after is null or s.not_after>clock_timestamp())) then
 raise exception 'Current MFA administrator required' using errcode='42501'; end if;
 if target=actor or not exists(select 1 from public.profiles where id=target and account_state='active' and verification_status<>'suspended' and not is_admin) then
 raise exception 'Choose an active non-administrator account' using errcode='23514'; end if;
 if requested_permissions is null or not(requested_permissions <@ array['support']::text[]) or cardinality(requested_permissions)>1 or array_position(requested_permissions,null) is not null then
 raise exception 'Unsupported staff permissions' using errcode='23514'; end if;
 if change_reason not in('role_assignment','role_change','access_removed') or change_reason is null then
 raise exception 'A valid access-change reason is required' using errcode='23514'; end if;
 select revision,permissions into current_revision,prior_permissions from private.staff_access where user_id=target for update;
 if coalesce(current_revision,0)<>expected_revision then raise exception 'Staff access changed; refresh before saving' using errcode='40001'; end if;
 if coalesce(prior_permissions,'{}')=requested_permissions then raise exception 'Staff access is unchanged' using errcode='23514'; end if;
 next_revision:=coalesce(current_revision,0)+1;
 insert into private.staff_access(user_id,permissions,revision) values(target,requested_permissions,next_revision)
 on conflict(user_id) do update set permissions=excluded.permissions,revision=excluded.revision,updated_at=clock_timestamp();
 insert into private.staff_access_changes(user_id,actor_id,revision,permissions,reason)
 values(target,actor,next_revision,requested_permissions,change_reason) returning id into receipt;
 insert into private.outbox(event_type,resource_type,resource_id,actor_id,recipient_ids,metadata)
 values('staff.access_changed','staff_access_change',receipt,actor,
 array(select distinct id from public.profiles where id=target or(is_admin and account_state='active' and verification_status<>'suspended')),
 jsonb_build_object('revision',next_revision));
 insert into private.audit(actor_id,event,resource_id,detail) values(actor,'staff.access_changed',target,jsonb_build_object('revision',next_revision,'reason',change_reason,'receipt_id',receipt));
 return jsonb_build_object('user_id',target,'permissions',requested_permissions,'revision',next_revision);
end $$;
