-- Departmental access never sets public.profiles.is_admin.
create table private.staff_access (
 user_id uuid primary key references public.profiles(id),
 permissions text[] not null default '{}' check(permissions <@ array['support']::text[] and cardinality(permissions)<=1),
 revision integer not null default 1 check(revision>0),
 updated_at timestamptz not null default clock_timestamp()
);
create table private.staff_access_changes (
 id uuid primary key default gen_random_uuid(),
 user_id uuid not null references public.profiles(id),
 actor_id uuid not null references public.profiles(id),
 revision integer not null check(revision>0),
 permissions text[] not null,
 reason text not null check(reason in('role_assignment','role_change','access_removed')),
 created_at timestamptz not null default clock_timestamp(),
 unique(user_id,revision)
);
alter table private.staff_access enable row level security;
alter table private.staff_access_changes enable row level security;
revoke all on private.staff_access,private.staff_access_changes from public,anon,authenticated,pitchside_api;
grant select on private.staff_access,private.staff_access_changes to pitchside_api;
create policy staff_access_runtime_read on private.staff_access for select to pitchside_api using(true);
create policy staff_access_changes_runtime_read on private.staff_access_changes for select to pitchside_api using(true);
create index staff_access_history on private.staff_access_changes(user_id,created_at,id);
create function private.has_staff_permission(uid uuid, permission text) returns boolean
language sql stable security definer set search_path='' as $$
 select permission='support' and exists(select 1 from public.profiles p where p.id=uid
 and p.account_state='active' and p.verification_status<>'suspended'
 and(p.is_admin or exists(select 1 from private.staff_access s where s.user_id=uid and permission=any(s.permissions))))
$$;
revoke all on function private.has_staff_permission(uuid,text) from public,anon,authenticated;
grant execute on function private.has_staff_permission(uuid,text) to pitchside_api;
create function private.change_staff_access(target uuid, actor uuid, session_id uuid, expected_revision integer, requested_permissions text[], change_reason text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare current_revision integer; prior_permissions text[]; receipt uuid; next_revision integer;
begin
 perform 1 from public.profiles where id in(target,actor) order by id for update;
 if not exists(select 1 from public.profiles p join auth.sessions s on s.user_id=p.id
 join auth.mfa_factors f on f.id=s.factor_id and f.user_id=p.id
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
revoke all on function private.change_staff_access(uuid,uuid,uuid,integer,text[],text) from public,anon,authenticated;
grant execute on function private.change_staff_access(uuid,uuid,uuid,integer,text[],text) to pitchside_api;
create function private.can_read_staff_access_notice(event_id uuid,uid uuid) returns boolean
language sql stable security definer set search_path='' as $$
 select exists(select 1 from private.outbox e join private.staff_access_changes c on c.id=e.resource_id
 join private.staff_access s on s.user_id=c.user_id and s.revision=c.revision
 join public.profiles p on p.id=uid
 where e.id=event_id and e.event_type='staff.access_changed' and e.resource_type='staff_access_change'
 and e.actor_id=c.actor_id and e.metadata->>'revision'=c.revision::text and uid=any(e.recipient_ids)
 and p.account_state='active' and p.verification_status<>'suspended' and(p.id=c.user_id or p.is_admin))
$$;
revoke all on function private.can_read_staff_access_notice(uuid,uuid) from public,anon,authenticated;
grant execute on function private.can_read_staff_access_notice(uuid,uuid) to pitchside_api;
create or replace function private.can_read_support_notice(event_id uuid,reader_id uuid) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from private.outbox e join private.support_case_transitions t on t.event_id=e.id and t.case_id=e.resource_id
 join private.support_cases c on c.id=t.case_id join public.profiles p on p.id=$2
 where e.id=$1 and e.resource_type='support_case' and $2=any(e.recipient_ids)
 and e.actor_id is not distinct from t.actor_id and e.metadata->>'case_version'=t.to_version::text
 and (t.actor_id is not null or exists(select 1 from private.guest_support_messages m where m.id=t.guest_message_id and m.case_id=c.id and m.author_kind='guest'))
 and c.version=t.to_version and c.status=t.status and c.assigned_to is not distinct from t.assigned_to
 and p.account_state='active' and p.verification_status<>'suspended'
 and ((e.event_type='support.case_assigned' and t.action='assign' and private.has_staff_permission(p.id,'support') and c.assigned_to=$2)
 or(e.event_type='support.case_status_changed' and t.action='status' and(private.has_staff_permission(p.id,'support') or(c.requester_id=$2 and exists(select 1 from public.conversation_members m where m.conversation_id=c.conversation_id and m.user_id=$2 and m.access_kind='participant'))))))
$$;
create or replace function private.can_read_support_overdue(event_id uuid,reader_id uuid) returns boolean
language sql stable security definer set search_path='' as $$
 select exists(select 1 from private.outbox e
 join private.support_response_reminders r on r.event_id=e.id and r.case_id=e.resource_id
 join private.support_cases c on c.id=r.case_id and c.response_phase=r.phase
 join public.profiles p on p.id=$2
 where e.id=$1 and e.event_type='support.response_overdue' and e.resource_type='support_case' and e.actor_id is null
 and e.metadata->>'response_phase'=r.phase::text and $2=any(e.recipient_ids)
 and private.has_staff_permission(p.id,'support') and p.account_state='active' and p.verification_status<>'suspended'
 and c.status in('open','in_progress') and c.response_due_at<=clock_timestamp() and c.response_paused_seconds is null
 and (c.contact_id is not null or exists(
  select 1 from public.conversations cv join public.conversation_members m on m.conversation_id=cv.id
  join public.profiles owner on owner.id=c.requester_id
  where cv.id=c.conversation_id and cv.state='open' and m.user_id=c.requester_id and m.access_kind='participant'
  and owner.account_state='active' and owner.verification_status<>'suspended')))
$$;
create or replace function private.can_read_guest_support_notice(event_id uuid,reader_id uuid) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from private.outbox e join private.guest_support_messages m on m.event_id=e.id and m.id=e.resource_id
 join private.support_cases c on c.id=m.case_id join public.profiles p on p.id=$2
 where m.content_removed_at is null and e.id=$1 and e.resource_type='support_guest_message' and e.metadata->>'case_id'=c.id::text and e.actor_id is not distinct from m.author_id
 and ((e.event_type='support.guest_message_received' and m.author_kind='guest') or(e.event_type='support.guest_reply_sent' and m.author_kind='staff'))
 and $2=any(e.recipient_ids) and private.has_staff_permission(p.id,'support') and p.account_state='active' and p.verification_status<>'suspended')
$$;
create or replace function public.can_read_notification(notification_id uuid) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from public.notifications n join private.outbox o on o.id=n.event_id join public.profiles p on p.id=n.user_id
 where n.id=notification_id and n.user_id=auth.uid() and case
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
