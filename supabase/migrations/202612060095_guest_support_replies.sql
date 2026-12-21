create table private.guest_support_preferences (
 contact_id uuid primary key references private.support_contacts(id) on delete cascade,
 proof_id uuid not null references private.guest_support_challenges(id),
 enabled boolean not null default true,
 version integer not null default 1 check(version>0),
 policy_version text not null default 'guest-support-updates-v1',
 updated_at timestamptz not null default clock_timestamp()
);
create table private.guest_support_messages (
 id uuid primary key,
 case_id uuid not null references private.support_cases(id) on delete cascade,
 author_kind text not null check(author_kind in('guest','staff')),
 author_id uuid,
 guest_session_id uuid,
 request_id uuid not null,
 body text not null check(length(body) between 1 and 4000),
 request_hash text not null check(request_hash ~ '^[a-f0-9]{64}$'),
 event_id uuid not null unique,
 created_at timestamptz not null default clock_timestamp(),
 unique(case_id,request_id),
 check((author_kind='guest' and author_id is null and guest_session_id is not null) or (author_kind='staff' and author_id is not null and guest_session_id is null))
);
create index guest_support_message_history on private.guest_support_messages(case_id,created_at,id);
alter table private.support_case_transitions alter column actor_id drop not null;
alter table private.support_case_transitions add column guest_message_id uuid unique references private.guest_support_messages(id) on delete cascade;
alter table private.support_case_transitions add constraint support_transition_actor check((actor_id is not null and guest_message_id is null) or (actor_id is null and action='status' and guest_message_id is not null));
create table private.guest_support_deliveries (
 id uuid primary key default gen_random_uuid(),
 case_id uuid not null references private.support_cases(id) on delete cascade,
 event_id uuid not null unique,
 purpose text not null check(purpose in('reply','status')),
 preference_version integer not null,
 proof_id uuid not null references private.guest_support_challenges(id),
 status text not null default 'queued' check(status in('queued','sending','accepted','ambiguous','failed','suppressed')),
 attempts integer not null default 0 check(attempts between 0 and 6),
 created_at timestamptz not null default clock_timestamp(),
 expires_at timestamptz not null default clock_timestamp()+interval '7 days',
 next_attempt_at timestamptz not null default clock_timestamp(),
 claim_token uuid,
 lease_expires_at timestamptz,
 smtp_started_at timestamptz,
 smtp_message_id text,
 smtp_recipient text,
 smtp_content_hash text
);
create index guest_support_delivery_due on private.guest_support_deliveries(next_attempt_at,id) where status='queued';
create index guest_support_delivery_leases on private.guest_support_deliveries(lease_expires_at,id) where status='sending';
create index guest_support_proof_leases on private.guest_support_challenges(lease_expires_at,id) where mail_status='sending';
alter table private.guest_support_preferences enable row level security;
alter table private.guest_support_messages enable row level security;
alter table private.guest_support_deliveries enable row level security;
create policy guest_preferences_runtime on private.guest_support_preferences to pitchside_api using(true) with check(true);
create policy guest_messages_runtime on private.guest_support_messages to pitchside_api using(true) with check(true);
create policy guest_deliveries_runtime on private.guest_support_deliveries to pitchside_api using(true) with check(true);
revoke all on private.guest_support_preferences,private.guest_support_messages,private.guest_support_deliveries from public,anon,authenticated;
grant select,insert on private.guest_support_preferences,private.guest_support_messages,private.guest_support_deliveries to pitchside_api;
grant update(proof_id,enabled,version,updated_at) on private.guest_support_preferences to pitchside_api;
grant update(status,attempts,next_attempt_at,claim_token,lease_expires_at,smtp_started_at,smtp_message_id,smtp_recipient,smtp_content_hash) on private.guest_support_deliveries to pitchside_api;
create or replace function private.can_read_support_notice(event_id uuid,reader_id uuid) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from private.outbox e join private.support_case_transitions t on t.event_id=e.id and t.case_id=e.resource_id
 join private.support_cases c on c.id=t.case_id join public.profiles p on p.id=$2
 where e.id=$1 and e.resource_type='support_case' and $2=any(e.recipient_ids)
 and e.actor_id is not distinct from t.actor_id and e.metadata->>'case_version'=t.to_version::text
 and (t.actor_id is not null or exists(select 1 from private.guest_support_messages m where m.id=t.guest_message_id and m.case_id=c.id and m.author_kind='guest'))
 and c.version=t.to_version and c.status=t.status and c.assigned_to is not distinct from t.assigned_to
 and p.account_state='active' and p.verification_status<>'suspended'
 and ((e.event_type='support.case_assigned' and t.action='assign' and p.is_admin and c.assigned_to=$2)
 or(e.event_type='support.case_status_changed' and t.action='status' and(p.is_admin or(c.requester_id=$2 and exists(select 1 from public.conversation_members m where m.conversation_id=c.conversation_id and m.user_id=$2 and m.access_kind='participant'))))))
$$;
create function private.can_read_guest_support_notice(event_id uuid,reader_id uuid) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from private.outbox e join private.guest_support_messages m on m.event_id=e.id and m.id=e.resource_id
 join private.support_cases c on c.id=m.case_id join public.profiles p on p.id=$2
 where e.id=$1 and e.resource_type='support_guest_message' and e.metadata->>'case_id'=c.id::text and e.actor_id is not distinct from m.author_id
 and ((e.event_type='support.guest_message_received' and m.author_kind='guest') or(e.event_type='support.guest_reply_sent' and m.author_kind='staff'))
 and $2=any(e.recipient_ids) and p.is_admin and p.account_state='active' and p.verification_status<>'suspended')
$$;
revoke all on function private.can_read_guest_support_notice(uuid,uuid) from public,anon,authenticated;
grant execute on function private.can_read_guest_support_notice(uuid,uuid) to pitchside_api;
create or replace function public.can_read_notification(notification_id uuid) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from public.notifications n join private.outbox o on o.id=n.event_id join public.profiles p on p.id=n.user_id
 where n.id=notification_id and n.user_id=auth.uid() and case
 when o.event_type in('support.guest_message_received','support.guest_reply_sent') then private.can_read_guest_support_notice(o.id,n.user_id)
 when o.event_type='support.response_overdue' then private.can_read_support_overdue(o.id,n.user_id)
 when o.event_type in('support.case_assigned','support.case_status_changed') then private.can_read_support_notice(o.id,n.user_id)
 when o.event_type like 'ops.%' or o.event_type='support.contact_received' then n.user_id=any(o.recipient_ids) and p.is_admin and p.account_state='active' and p.verification_status<>'suspended'
 else true end)
$$;
