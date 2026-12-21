alter table private.support_cases
 add column response_phase integer not null default 1 check(response_phase>0),
 add column response_started_at timestamptz,
 add column response_due_at timestamptz,
 add column response_paused_seconds double precision check(response_paused_seconds>=0),
 add column response_hours integer not null default 24 check(response_hours between 1 and 720),
 add column response_policy_version text not null default 'draft-support-response-v1';
update private.support_cases set response_started_at=clock_timestamp(),response_due_at=clock_timestamp()+interval '24 hours'
 where status in('open','in_progress');
update private.support_cases s set response_paused_seconds=86400,response_due_at=null
 where exists(select 1 from public.conversations c where c.id=s.conversation_id and c.state='closed') and s.response_due_at is not null;
create table private.support_response_phases (
 case_id uuid not null references private.support_cases(id) on delete cascade,
 phase integer not null,
 started_at timestamptz not null,
 initial_due_at timestamptz not null,
 hours integer not null,
 policy_version text not null,
 primary key(case_id,phase)
);
insert into private.support_response_phases
 select id,response_phase,response_started_at,response_started_at+interval '24 hours',response_hours,response_policy_version
 from private.support_cases where response_started_at is not null;
create table private.support_response_messages (
 message_id uuid primary key,
 case_id uuid not null references private.support_cases(id) on delete cascade,
 processed_at timestamptz not null default clock_timestamp()
);
create table private.support_response_reminders (
 case_id uuid not null references private.support_cases(id) on delete cascade,
 phase integer not null,
 due_at timestamptz not null,
 event_id uuid not null unique,
 created_at timestamptz not null default clock_timestamp(),
 primary key(case_id,phase)
);
alter table private.support_response_phases enable row level security;
alter table private.support_response_messages enable row level security;
alter table private.support_response_reminders enable row level security;
create policy support_phase_runtime on private.support_response_phases to pitchside_api using(true) with check(true);
create policy support_response_message_runtime on private.support_response_messages to pitchside_api using(true) with check(true);
create policy support_reminder_runtime on private.support_response_reminders to pitchside_api using(true) with check(true);
revoke all on private.support_response_phases,private.support_response_messages,private.support_response_reminders from public,anon,authenticated;
grant select,insert on private.support_response_phases,private.support_response_messages,private.support_response_reminders to pitchside_api;
grant update(response_phase,response_started_at,response_due_at,response_paused_seconds,response_hours,response_policy_version) on private.support_cases to pitchside_api;
create index support_response_due on private.support_cases(response_due_at,id) where response_due_at is not null;
create function private.can_read_support_overdue(event_id uuid,reader_id uuid) returns boolean
language sql stable security definer set search_path='' as $$
 select exists(select 1 from private.outbox e
 join private.support_response_reminders r on r.event_id=e.id and r.case_id=e.resource_id
 join private.support_cases c on c.id=r.case_id and c.response_phase=r.phase
 join public.profiles p on p.id=$2
 where e.id=$1 and e.event_type='support.response_overdue' and e.resource_type='support_case' and e.actor_id is null
 and e.metadata->>'response_phase'=r.phase::text and $2=any(e.recipient_ids)
 and p.is_admin and p.account_state='active' and p.verification_status<>'suspended'
 and c.status in('open','in_progress') and c.response_due_at<=clock_timestamp() and c.response_paused_seconds is null
 and (c.contact_id is not null or exists(
  select 1 from public.conversations cv join public.conversation_members m on m.conversation_id=cv.id
  join public.profiles owner on owner.id=c.requester_id
  where cv.id=c.conversation_id and cv.state='open' and m.user_id=c.requester_id and m.access_kind='participant'
  and owner.account_state='active' and owner.verification_status<>'suspended')))
$$;
revoke all on function private.can_read_support_overdue(uuid,uuid) from public,anon,authenticated;
grant execute on function private.can_read_support_overdue(uuid,uuid) to pitchside_api;
create or replace function public.can_read_notification(notification_id uuid) returns boolean
language sql stable security definer set search_path='' as $$
 select exists(select 1 from public.notifications n join private.outbox o on o.id=n.event_id
 join public.profiles p on p.id=n.user_id where n.id=notification_id and n.user_id=auth.uid()
 and case when o.event_type='support.response_overdue' then private.can_read_support_overdue(o.id,n.user_id)
 when o.event_type in('support.case_assigned','support.case_status_changed') then private.can_read_support_notice(o.id,n.user_id)
 when o.event_type like 'ops.%' or o.event_type='support.contact_received'
   then n.user_id=any(o.recipient_ids) and p.is_admin and p.account_state='active' and p.verification_status<>'suspended'
 else true end)
$$;
