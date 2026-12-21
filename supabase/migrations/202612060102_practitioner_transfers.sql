create table private.practitioner_transfers (
 id uuid primary key,
 booking_id uuid not null references public.bookings(id),
 attempt_id uuid not null references private.payment_attempts(id),
 connect_id uuid not null references private.connect_accounts(id),
 authorized_by uuid not null references public.profiles(id),
 platform_id text not null,
 destination_id text not null,
 payment_intent text not null,
 source_charge text,
 amount integer not null check(amount>0),
 captured_amount integer not null check(captured_amount>=amount),
 currency text not null check(currency='eur'),
 provider_transfer_id text unique,
 status text not null default 'queued' check(status in('queued','verifying','dispatching','submitted','held','cancelled')),
 revision integer not null default 1,
 attempts integer not null default 0 check(attempts between 0 and 6),
 first_sent_at timestamptz,
 claim_token uuid,
 lease_until timestamptz,
 next_attempt_at timestamptz not null default clock_timestamp(),
 error text,
 created_at timestamptz not null default clock_timestamp(),
 submitted_at timestamptz,
 check(platform_id ~ '^acct_[A-Za-z0-9_]+$' and destination_id ~ '^acct_[A-Za-z0-9_]+$' and platform_id<>destination_id),
 check(payment_intent ~ '^pi_[A-Za-z0-9_]+$'),
 check(source_charge is null or source_charge ~ '^ch_[A-Za-z0-9_]+$'),
 check(provider_transfer_id is null or provider_transfer_id ~ '^tr_[A-Za-z0-9_]+$'),
 check((status in('verifying','dispatching'))=(claim_token is not null and lease_until is not null)),
 check(status<>'submitted' or (provider_transfer_id is not null and source_charge is not null and first_sent_at is not null and submitted_at is not null))
);
create unique index practitioner_transfer_active_booking on private.practitioner_transfers(booking_id) where status<>'cancelled';
create index practitioner_transfer_work on private.practitioner_transfers(next_attempt_at,id) where status in('queued','verifying','dispatching');
alter table private.practitioner_transfers enable row level security;
create policy transfer_runtime on private.practitioner_transfers to pitchside_api using(true) with check(true);
revoke all on private.practitioner_transfers from public,anon,authenticated;
grant select,insert on private.practitioner_transfers to pitchside_api;
grant update(source_charge,provider_transfer_id,status,revision,attempts,first_sent_at,claim_token,lease_until,next_attempt_at,error,submitted_at) on private.practitioner_transfers to pitchside_api;
create function private.guard_transfer_binding() returns trigger language plpgsql set search_path='' as $$
begin
 if (old.source_charge is not null and old.source_charge is distinct from new.source_charge)
 or (old.provider_transfer_id is not null and old.provider_transfer_id is distinct from new.provider_transfer_id)
 or (old.first_sent_at is not null and old.first_sent_at is distinct from new.first_sent_at)
 then raise exception using errcode='23514',message='Transfer binding is immutable'; end if;
 return new;
end $$;
create trigger transfer_binding before update on private.practitioner_transfers for each row execute function private.guard_transfer_binding();
create trigger live_transfer_authorizer before insert on private.practitioner_transfers for each row execute function private.guard_live_account_write('authorized_by');
revoke all on function private.guard_transfer_binding() from public,anon,authenticated;
create function private.can_read_transfer_notice(eid uuid,uid uuid) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from private.outbox e join private.practitioner_transfers t on t.id=e.resource_id
 join public.bookings b on b.id=t.booking_id join public.profiles p on p.id=uid
 where e.id=eid and e.resource_type='practitioner_transfer' and uid=any(e.recipient_ids)
 and e.metadata->>'revision'=t.revision::text and p.account_state='active' and p.verification_status<>'suspended'
 and ((e.event_type='transfer.submitted' and t.status='submitted' and uid=b.practitioner_id)
 or(e.event_type='transfer.failed' and t.status='held' and (uid=b.practitioner_id or p.is_admin))))
$$;
revoke all on function private.can_read_transfer_notice(uuid,uuid) from public,anon,authenticated;
grant execute on function private.can_read_transfer_notice(uuid,uuid) to pitchside_api;
create or replace function public.can_read_notification(notification_id uuid) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from public.notifications n join private.outbox o on o.id=n.event_id join public.profiles p on p.id=n.user_id
 where n.id=notification_id and n.user_id=auth.uid() and case
 when o.event_type in('transfer.submitted','transfer.failed') then private.can_read_transfer_notice(o.id,n.user_id)
 when o.event_type in('connect.ready','connect.action_required') then private.can_read_connect_notice(o.id,n.user_id)
 when o.event_type in('support.guest_message_received','support.guest_reply_sent') then private.can_read_guest_support_notice(o.id,n.user_id)
 when o.event_type='support.response_overdue' then private.can_read_support_overdue(o.id,n.user_id)
 when o.event_type in('support.case_assigned','support.case_status_changed') then private.can_read_support_notice(o.id,n.user_id)
 when o.event_type like 'ops.%' or o.event_type='support.contact_received' then n.user_id=any(o.recipient_ids) and p.is_admin and p.account_state='active' and p.verification_status<>'suspended'
 else true end)
$$;
