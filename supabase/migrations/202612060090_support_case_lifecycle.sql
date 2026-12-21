create table private.support_cases (
 id uuid primary key,
 contact_id uuid unique references private.support_contacts(id) on delete cascade,
 conversation_id uuid unique references public.conversations(id) on delete cascade,
 requester_id uuid references public.profiles(id),
 assigned_to uuid references public.profiles(id) on delete set null,
 status text not null default 'open' check(status in('open','in_progress','waiting_on_requester','resolved')),
 version integer not null default 1 check(version>0),
 intake_request_id uuid unique,
 intake_hash text check(intake_hash ~ '^[a-f0-9]{64}$'),
 created_at timestamptz not null default clock_timestamp(),
 updated_at timestamptz not null default clock_timestamp(),
 check((contact_id is not null and conversation_id is null and requester_id is null) or
       (contact_id is null and conversation_id is not null and requester_id is not null)),
 check((intake_request_id is null)=(intake_hash is null))
);
create table private.support_case_transitions (
 id uuid primary key default gen_random_uuid(),
 case_id uuid not null references private.support_cases(id) on delete cascade,
 from_version integer not null,
 to_version integer not null check(to_version=from_version+1),
 action text not null check(action in('assign','status')),
 actor_id uuid not null,
 assigned_to uuid,
 status text not null check(status in('open','in_progress','waiting_on_requester','resolved')),
 reason text not null check(length(reason) between 10 and 2000),
 event_id uuid not null unique,
 policy_version text not null,
 created_at timestamptz not null default clock_timestamp(),
 unique(case_id,from_version)
);
insert into private.support_cases(id,contact_id,created_at,updated_at)
 select id,id,created_at,created_at from private.support_contacts;
insert into private.support_cases(id,conversation_id,requester_id,created_at,updated_at)
 select c.id,c.id,m.author_id,c.created_at,c.created_at from public.conversations c
 join lateral(select author_id from public.messages where conversation_id=c.id order by created_at,id limit 1) m on true
 where c.kind='support';
alter table private.support_cases enable row level security;
alter table private.support_case_transitions enable row level security;
create policy support_case_runtime on private.support_cases to pitchside_api using(true) with check(true);
create policy support_transition_runtime on private.support_case_transitions to pitchside_api using(true) with check(true);
revoke all on private.support_cases,private.support_case_transitions from public,anon,authenticated;
grant select,insert on private.support_cases,private.support_case_transitions to pitchside_api;
grant update(assigned_to,status,version,updated_at) on private.support_cases to pitchside_api;
create index support_cases_queue on private.support_cases(created_at,id);
create index support_cases_requester on private.support_cases(requester_id,created_at,id);

-- One predicate for notification lists, exports and direct authenticated reads.
create function private.can_read_support_notice(event_id uuid, reader_id uuid) returns boolean
language sql stable security definer set search_path='' as $$
 select exists(select 1 from private.outbox e
 join private.support_case_transitions t on t.event_id=e.id and t.case_id=e.resource_id
 join private.support_cases c on c.id=t.case_id
 join public.profiles p on p.id=reader_id
 where e.id=event_id and e.resource_type='support_case' and reader_id=any(e.recipient_ids)
 and e.actor_id=t.actor_id and e.metadata->>'case_version'=t.to_version::text
 and c.version=t.to_version and c.status=t.status and c.assigned_to is not distinct from t.assigned_to
 and p.account_state='active' and p.verification_status<>'suspended'
 and ((e.event_type='support.case_assigned' and t.action='assign' and p.is_admin and c.assigned_to=reader_id)
 or (e.event_type='support.case_status_changed' and t.action='status' and
   (p.is_admin or (c.requester_id=reader_id and exists(select 1 from public.conversation_members m where m.conversation_id=c.conversation_id and m.user_id=reader_id and m.access_kind='participant'))))))
$$;
revoke all on function private.can_read_support_notice(uuid,uuid) from public,anon,authenticated;
grant execute on function private.can_read_support_notice(uuid,uuid) to pitchside_api;
create or replace function public.can_read_notification(notification_id uuid) returns boolean
language sql stable security definer set search_path='' as $$
 select exists(select 1 from public.notifications n join private.outbox o on o.id=n.event_id
 join public.profiles p on p.id=n.user_id where n.id=notification_id and n.user_id=auth.uid()
 and case when o.event_type in('support.case_assigned','support.case_status_changed')
   then private.can_read_support_notice(o.id,n.user_id)
 when o.event_type like 'ops.%' or o.event_type='support.contact_received'
   then n.user_id=any(o.recipient_ids) and p.is_admin and p.account_state='active' and p.verification_status<>'suspended'
 else true end)
$$;
