create table private.support_contacts (
 id uuid primary key default gen_random_uuid(),
 request_id uuid not null unique,
 request_hash text not null check(request_hash ~ '^[a-f0-9]{64}$'),
 event_id uuid not null unique,
 name text not null check(length(name) between 2 and 100),
 email text not null check(length(email) between 3 and 254 and email=lower(email)),
 topic text not null check(topic in('booking','account','practitioner','club','other')),
 message text not null check(length(message) between 10 and 4000),
 consent_version text not null,
 created_at timestamptz not null default clock_timestamp()
);
alter table private.support_contacts enable row level security;
create policy contact_runtime on private.support_contacts to pitchside_api using(true) with check(true);
revoke all on private.support_contacts from public,anon,authenticated;
grant select,insert on private.support_contacts to pitchside_api;
create index support_contacts_created on private.support_contacts(created_at,id);

create or replace function public.can_read_notification(notification_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
 select exists (
  select 1 from public.notifications n join private.outbox o on o.id=n.event_id
  join public.profiles p on p.id=n.user_id
  where n.id=notification_id and n.user_id=auth.uid()
   and ((o.event_type not like 'ops.%' and o.event_type<>'support.contact_received') or (
    n.user_id=any(o.recipient_ids) and p.is_admin and p.account_state='active' and p.verification_status<>'suspended'
   ))
 );
$$;
