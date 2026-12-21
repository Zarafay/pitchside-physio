-- Bank payouts are account-level observations, never inferred booking settlements.
create table private.bank_payout_events (
 id text primary key check(id ~ '^evt_[A-Za-z0-9_]+$'),
 platform_id text not null check(platform_id ~ '^acct_[A-Za-z0-9_]+$'),
 account_id text not null check(account_id ~ '^acct_[A-Za-z0-9_]+$' and account_id<>platform_id),
 payout_id text not null check(payout_id ~ '^po_[A-Za-z0-9_]+$'),
 event_type text not null check(event_type in('payout.created','payout.updated','payout.paid','payout.failed','payout.canceled','payout.reconciliation_completed')),
 event_created bigint not null check(event_created>=0),
 fingerprint text not null check(fingerprint ~ '^[a-f0-9]{64}$'),
 received_at timestamptz not null default clock_timestamp(),
 applied_at timestamptz
);
create index bank_payout_events_unmapped on private.bank_payout_events(platform_id,account_id,received_at,id) where applied_at is null;
create table private.bank_payouts (
 id uuid primary key default gen_random_uuid(),
 connect_id uuid not null references private.connect_accounts(id),
 provider_id text not null check(provider_id ~ '^po_[A-Za-z0-9_]+$'),
 created_at timestamptz not null default clock_timestamp(),
 amount integer check(amount>0),
 currency text check(currency ~ '^[a-z]{3}$'),
 provider_created bigint check(provider_created>=0),
 status text check(status in('pending','in_transit','paid','failed','canceled')),
 arrival_date bigint check(arrival_date>=0),
 method text check(method in('standard','instant')),
 destination_type text check(destination_type in('bank_account','card')),
 automatic boolean,
 revision integer not null default 1 check(revision>0),
 generation bigint not null default 1 check(generation>0),
 synced_generation bigint not null default 0 check(synced_generation>=0 and synced_generation<=generation),
 sync_token uuid,
 sync_lease_until timestamptz,
 sync_attempts integer not null default 0 check(sync_attempts between 0 and 6),
 retry_count integer not null default 0 check(retry_count between 0 and 3),
 next_sync_at timestamptz not null default clock_timestamp(),
 checked_at timestamptz,
 sync_error text check(sync_error in('unavailable','invalid_payout')),
 unique(connect_id,provider_id),
 check((status is null and amount is null and currency is null and provider_created is null and arrival_date is null and method is null and destination_type is null and automatic is null and checked_at is null)
 or(status is not null and amount is not null and currency is not null and provider_created is not null and arrival_date is not null and method is not null and destination_type is not null and automatic is not null and checked_at is not null))
);
create index bank_payout_sync_due on private.bank_payouts(next_sync_at,id);
create index bank_payout_history on private.bank_payouts(connect_id,created_at desc,id desc);
create table private.bank_payout_transitions (
 id uuid primary key default gen_random_uuid(),
 payout_id uuid not null references private.bank_payouts(id),
 revision integer not null check(revision>0),
 status text not null check(status in('pending','in_transit','paid','failed','canceled')),
 arrival_date bigint not null check(arrival_date>=0),
 created_at timestamptz not null default clock_timestamp(),
 unique(payout_id,revision)
);
alter table private.bank_payout_events enable row level security;
alter table private.bank_payouts enable row level security;
alter table private.bank_payout_transitions enable row level security;
create policy bank_payout_events_runtime on private.bank_payout_events to pitchside_api using(true) with check(true);
create policy bank_payouts_runtime on private.bank_payouts to pitchside_api using(true) with check(true);
create policy bank_payout_transitions_runtime on private.bank_payout_transitions to pitchside_api using(true) with check(true);
revoke all on private.bank_payout_events,private.bank_payouts,private.bank_payout_transitions from public,anon,authenticated;
grant select,insert on private.bank_payout_events,private.bank_payouts,private.bank_payout_transitions to pitchside_api;
grant update(applied_at) on private.bank_payout_events to pitchside_api;
grant update(amount,currency,provider_created,status,arrival_date,method,destination_type,automatic,revision,generation,synced_generation,sync_token,sync_lease_until,sync_attempts,retry_count,next_sync_at,checked_at,sync_error) on private.bank_payouts to pitchside_api;
create function private.guard_bank_payout_binding() returns trigger language plpgsql set search_path='' as $$
begin
 if (new.connect_id,new.provider_id,new.created_at) is distinct from (old.connect_id,old.provider_id,old.created_at)
 or(old.amount is not null and (new.amount,new.currency,new.provider_created,new.method,new.destination_type,new.automatic) is distinct from (old.amount,old.currency,old.provider_created,old.method,old.destination_type,old.automatic))
 then raise exception using errcode='23514',message='Bank payout binding is immutable'; end if;
 return new;
end $$;
create trigger bank_payout_binding before update on private.bank_payouts for each row execute function private.guard_bank_payout_binding();
revoke all on function private.guard_bank_payout_binding() from public,anon,authenticated;
create function private.can_read_bank_payout_notice(eid uuid,uid uuid) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from private.outbox e join private.bank_payout_transitions t on t.id=e.resource_id
 join private.bank_payouts b on b.id=t.payout_id join private.connect_accounts a on a.id=b.connect_id join public.profiles p on p.id=uid
 where e.id=eid and e.resource_type='bank_payout_transition' and e.actor_id is null and uid=any(e.recipient_ids)
 and e.metadata->>'revision'=t.revision::text and b.revision=t.revision and b.status=t.status and b.arrival_date=t.arrival_date
 and b.synced_generation=b.generation and b.sync_error is null and b.checked_at>now()-interval '1 day'
 and p.account_state='active' and p.verification_status<>'suspended'
 and ((uid=a.user_id and p.is_practitioner) or(p.is_admin and b.status='failed'))
 and (e.event_type='payout.updated' or(e.event_type='payout.pending' and b.status='pending')
 or(e.event_type='payout.in_transit' and b.status='in_transit') or(e.event_type='payout.paid' and b.status='paid')
 or(e.event_type='payout.failed' and b.status='failed') or(e.event_type='payout.canceled' and b.status='canceled')))
$$;
revoke all on function private.can_read_bank_payout_notice(uuid,uuid) from public,anon,authenticated;
grant execute on function private.can_read_bank_payout_notice(uuid,uuid) to pitchside_api;
create or replace function public.can_read_notification(notification_id uuid) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from public.notifications n join private.outbox o on o.id=n.event_id join public.profiles p on p.id=n.user_id
 where n.id=notification_id and n.user_id=auth.uid() and case
 when o.resource_type='bank_payout_transition' then private.can_read_bank_payout_notice(o.id,n.user_id)
 when o.event_type in('transfer.submitted','transfer.failed','payout.reversed') then private.can_read_transfer_notice(o.id,n.user_id)
 when o.event_type in('connect.ready','connect.action_required') then private.can_read_connect_notice(o.id,n.user_id)
 when o.event_type in('support.guest_message_received','support.guest_reply_sent') then private.can_read_guest_support_notice(o.id,n.user_id)
 when o.event_type='support.response_overdue' then private.can_read_support_overdue(o.id,n.user_id)
 when o.event_type in('support.case_assigned','support.case_status_changed') then private.can_read_support_notice(o.id,n.user_id)
 when o.event_type like 'ops.%' or o.event_type='support.contact_received' then n.user_id=any(o.recipient_ids) and p.is_admin and p.account_state='active' and p.verification_status<>'suspended'
 else true end)
$$;
