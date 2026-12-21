-- Separate verification permission; it does not imply support or full admin.
alter table private.staff_access drop constraint staff_access_permissions_check;
alter table private.staff_access add constraint staff_access_permissions_check check(permissions <@ array['support','verification']::text[] and cardinality(permissions)<=2);
create or replace function private.has_staff_permission(uid uuid, permission text) returns boolean
language sql stable security definer set search_path='' as $$
 select permission in('support','verification') and exists(select 1 from public.profiles p where p.id=uid
 and p.account_state='active' and p.verification_status<>'suspended'
 and(p.is_admin or exists(select 1 from private.staff_access s where s.user_id=uid and permission=any(s.permissions))))
$$;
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
 if requested_permissions is null or not(requested_permissions <@ array['support','verification']::text[]) or cardinality(requested_permissions)>2 or array_position(requested_permissions,null) is not null then
 raise exception 'Unsupported staff permissions' using errcode='23514'; end if;
 if cardinality(requested_permissions)<>(select count(distinct p) from unnest(requested_permissions) p) then raise exception 'Duplicate staff permissions' using errcode='23514'; end if;
 requested_permissions:=array(select p from unnest(requested_permissions) p order by p);
 if (cardinality(requested_permissions)=0)<>(change_reason='access_removed') then raise exception 'Access-change reason does not match permissions' using errcode='23514'; end if;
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

create or replace function private.notify_practitioner_registration() returns trigger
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
        where private.has_staff_permission(p.id,'verification')
          and u.email_confirmed_at is not null and p.id<>new.id));
  insert into private.audit(actor_id,event,resource_id,detail)
    values(new.id,'account.practitioner_registered',new.id,'{}');
  return new;
end;
$$;

create or replace function private.registration_notice_allowed(subject uuid,recipient uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select exists (
    select 1 from private.practitioner_registrations r
      join public.profiles p on p.id=r.user_id join auth.users u on u.id=p.id
      join public.profiles a on a.id=recipient join auth.users au on au.id=a.id
    where r.user_id=subject and p.is_practitioner and p.verification_status<>'suspended'
      and p.account_state='active' and u.email_confirmed_at is not null and private.has_staff_permission(a.id,'verification')
      and a.verification_status<>'suspended' and au.email_confirmed_at is not null
      and a.id<>p.id
  );
$$;

create function private.can_read_verification_notice(event_id uuid,uid uuid) returns boolean
language sql stable security definer set search_path='' as $$
 select exists(select 1 from private.outbox e join public.profiles p on p.id=uid
 where e.id=event_id and uid=any(e.recipient_ids) and p.account_state='active' and p.verification_status<>'suspended'
 and ((e.resource_type='credential' and exists(select 1 from public.credentials c join public.profiles owner on owner.id=c.user_id
 where c.id=e.resource_id and owner.account_state='active' and owner.verification_status<>'suspended'
 and(c.user_id=uid or private.has_staff_permission(uid,'verification'))))
 or(e.event_type='account.practitioner_registered' and e.resource_type='profile' and private.registration_notice_allowed(e.resource_id,uid))))
$$;
revoke all on function private.can_read_verification_notice(uuid,uuid) from public,anon,authenticated;
grant execute on function private.can_read_verification_notice(uuid,uuid) to pitchside_api;

create or replace function public.can_read_notification(notification_id uuid) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from public.notifications n join private.outbox o on o.id=n.event_id join public.profiles p on p.id=n.user_id
 where n.id=notification_id and n.user_id=auth.uid() and case
 when o.resource_type='credential' or o.event_type='account.practitioner_registered' then private.can_read_verification_notice(o.id,n.user_id)
 when o.event_type='staff.access_changed' then private.can_read_staff_access_notice(o.id,n.user_id)
 when o.event_type='support.contact_received' then n.user_id=any(o.recipient_ids) and private.has_staff_permission(n.user_id,'support')
 when o.resource_type='bank_payout_transition' then private.can_read_bank_payout_notice(o.id,n.user_id)
 when o.event_type in('transfer.submitted','transfer.failed','payout.reversed') then private.can_read_transfer_notice(o.id,n.user_id)
 when o.event_type in('connect.ready','connect.action_required') then private.can_read_connect_notice(o.id,n.user_id)
 when o.event_type in('support.guest_message_received','support.guest_reply_sent') then private.can_read_guest_support_notice(o.id,n.user_id)
 when o.event_type='support.response_overdue' then private.can_read_support_overdue(o.id,n.user_id)
 when o.event_type in('support.case_assigned','support.case_status_changed') then private.can_read_support_notice(o.id,n.user_id)
 when o.event_type like 'ops.%' then n.user_id=any(o.recipient_ids) and p.is_admin and p.account_state='active' and p.verification_status<>'suspended'
 else true end)
$$;
