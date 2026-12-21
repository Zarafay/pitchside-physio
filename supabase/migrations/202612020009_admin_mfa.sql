-- MFA confirmation/removal events also cover changes made directly through Auth.
create function private.handle_pitchside_mfa_change() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  uid uuid;
  changed boolean := false;
  operation text;
begin
  if tg_op='UPDATE' then
    uid := new.user_id;
    changed := old.status<>'verified' and new.status='verified';
    operation := 'enrolled';
  elsif tg_op='DELETE' then
    uid := old.user_id;
    changed := old.status='verified';
    operation := 'removed';
  end if;
  if changed and exists(select 1 from public.profiles where id=uid) then
    insert into private.outbox(event_type,resource_type,resource_id,actor_id,recipient_ids,metadata)
      values('auth.mfa_changed','profile',uid,uid,array[uid],jsonb_build_object('change',operation));
    insert into private.audit(actor_id,event,resource_id,detail)
      values(uid,'auth.mfa_changed',uid,jsonb_build_object('change',operation));
  end if;
  return null;
end;
$$;
revoke all on function private.handle_pitchside_mfa_change() from public,anon,authenticated;
create trigger pitchside_mfa_change after update of status or delete on auth.mfa_factors
  for each row execute function private.handle_pitchside_mfa_change();

create or replace function public.has_active_session() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from auth.sessions s join public.profiles p on p.id=s.user_id
      join auth.users u on u.id=s.user_id
      left join auth.mfa_factors f on f.id=s.factor_id and f.user_id=s.user_id
    where s.id=nullif(auth.jwt()->>'session_id','')::uuid and s.user_id=auth.uid()
      and (s.not_after is null or s.not_after>now())
      and p.verification_status<>'suspended' and u.email_confirmed_at is not null
      and (not p.is_admin or (auth.jwt()->>'aal'='aal2' and s.aal='aal2' and f.status='verified'))
  );
$$;
