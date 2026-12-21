create table private.connect_accounts (
 id uuid primary key default gen_random_uuid(),
 user_id uuid not null unique references public.profiles(id),
 platform_id text not null check(platform_id ~ '^acct_[A-Za-z0-9_]+$'),
 account_id text unique check(account_id ~ '^acct_[A-Za-z0-9_]+$'),
 created_at timestamptz not null default clock_timestamp(),
 create_started_at timestamptz,
 create_token uuid,
 create_lease_until timestamptz,
 create_error text check(create_error in('unconfirmed','review_required')),
 state text not null default 'pending' check(state in('pending','action_required','ready')),
 version integer not null default 1 check(version>0),
 details_submitted boolean not null default false,
 payouts_enabled boolean not null default false,
 transfers_active boolean not null default false,
 requirements_due integer not null default 0 check(requirements_due between 0 and 1000),
 pending_verification integer not null default 0 check(pending_verification between 0 and 1000),
 disabled boolean not null default false,
 generation bigint not null default 1,
 synced_generation bigint not null default 0 check(synced_generation>=0 and synced_generation<=generation),
 sync_token uuid,
 sync_lease_until timestamptz,
 sync_attempts integer not null default 0 check(sync_attempts between 0 and 6),
 next_sync_at timestamptz not null default clock_timestamp(),
 checked_at timestamptz,
 sync_error text check(sync_error in('unavailable','invalid_account')),
 check(account_id is null or account_id<>platform_id)
);
create table private.connect_webhooks (
 id text primary key check(id ~ '^evt_[A-Za-z0-9_]+$'),
 platform_id text not null,
 account_id text not null,
 event_created bigint not null,
 fingerprint text not null check(fingerprint ~ '^[a-f0-9]{64}$'),
 received_at timestamptz not null default clock_timestamp(),
 applied_at timestamptz
);
create index connect_refresh_due on private.connect_accounts(next_sync_at,id) where account_id is not null;
create index connect_unmapped_callbacks on private.connect_webhooks(platform_id,account_id) where applied_at is null;
create table private.connect_transitions (
 id uuid primary key default gen_random_uuid(),
 connect_id uuid not null references private.connect_accounts(id),
 version integer not null,
 state text not null check(state in('pending','action_required','ready')),
 created_at timestamptz not null default clock_timestamp(),
 unique(connect_id,version)
);
alter table private.connect_accounts enable row level security;
alter table private.connect_webhooks enable row level security;
alter table private.connect_transitions enable row level security;
create policy connect_runtime on private.connect_accounts to pitchside_api using(true) with check(true);
create policy connect_webhook_runtime on private.connect_webhooks to pitchside_api using(true) with check(true);
create policy connect_transition_runtime on private.connect_transitions to pitchside_api using(true) with check(true);
revoke all on private.connect_accounts,private.connect_webhooks,private.connect_transitions from public,anon,authenticated;
grant select,insert on private.connect_accounts,private.connect_webhooks,private.connect_transitions to pitchside_api;
grant update(account_id,create_started_at,create_token,create_lease_until,create_error,state,version,details_submitted,payouts_enabled,transfers_active,requirements_due,pending_verification,disabled,generation,synced_generation,sync_token,sync_lease_until,sync_attempts,next_sync_at,checked_at,sync_error) on private.connect_accounts to pitchside_api;
grant update(applied_at) on private.connect_webhooks to pitchside_api;
create trigger live_connect_account before insert on private.connect_accounts for each row execute function private.guard_live_account_write('user_id');
create function private.guard_connect_binding() returns trigger language plpgsql set search_path='' as $$
begin
 if old.account_id is not null and new.account_id is distinct from old.account_id then
  raise exception using errcode='23514',message='Connected account binding is immutable';
 end if;
 return new;
end $$;
create trigger connect_binding_immutable before update on private.connect_accounts for each row execute function private.guard_connect_binding();
revoke all on function private.guard_connect_binding() from public,anon,authenticated;

create function private.can_read_connect_notice(event_id uuid,reader_id uuid) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from private.outbox e join private.connect_transitions t on t.id=e.resource_id
 join private.connect_accounts a on a.id=t.connect_id join public.profiles p on p.id=a.user_id
 where e.id=$1 and e.resource_type='connect_transition' and e.actor_id is null and a.user_id=$2 and $2=any(e.recipient_ids)
 and e.metadata->>'version'=t.version::text and a.version=t.version and a.state=t.state
 and a.synced_generation=a.generation and a.checked_at>now()-interval '1 day' and a.sync_error is null
 and p.account_state='active' and p.verification_status<>'suspended' and p.is_practitioner
 and ((e.event_type='connect.ready' and t.state='ready') or(e.event_type='connect.action_required' and t.state='action_required')))
$$;
revoke all on function private.can_read_connect_notice(uuid,uuid) from public,anon,authenticated;
grant execute on function private.can_read_connect_notice(uuid,uuid) to pitchside_api;
create or replace function public.can_read_notification(notification_id uuid) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from public.notifications n join private.outbox o on o.id=n.event_id join public.profiles p on p.id=n.user_id
 where n.id=notification_id and n.user_id=auth.uid() and case
 when o.event_type in('connect.ready','connect.action_required') then private.can_read_connect_notice(o.id,n.user_id)
 when o.event_type in('support.guest_message_received','support.guest_reply_sent') then private.can_read_guest_support_notice(o.id,n.user_id)
 when o.event_type='support.response_overdue' then private.can_read_support_overdue(o.id,n.user_id)
 when o.event_type in('support.case_assigned','support.case_status_changed') then private.can_read_support_notice(o.id,n.user_id)
 when o.event_type like 'ops.%' or o.event_type='support.contact_received' then n.user_id=any(o.recipient_ids) and p.is_admin and p.account_state='active' and p.verification_status<>'suspended'
 else true end)
$$;
