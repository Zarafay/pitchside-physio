-- Signed platform transfer observations share the durable provider inbox/recovery path.
alter table private.provider_events add column platform_id text check(platform_id is null or platform_id ~ '^acct_[A-Za-z0-9_]+$');
alter table private.provider_events drop constraint provider_events_projection_version_check;
alter table private.provider_events add constraint provider_events_projection_version_check check(projection_version in(1,2,3));
create function private.guard_provider_platform() returns trigger language plpgsql set search_path='' as $$
begin
 if old.platform_id is not null and old.platform_id is distinct from new.platform_id then
 raise exception using errcode='23514',message='Provider event platform is immutable'; end if;
 return new;
end $$;
create trigger provider_event_platform before update on private.provider_events for each row execute function private.guard_provider_platform();
revoke all on function private.guard_provider_platform() from public,anon,authenticated;

alter table private.practitioner_transfers add column amount_reversed integer not null default 0 check(amount_reversed>=0 and amount_reversed<=amount);
create function private.guard_transfer_reversal_total() returns trigger language plpgsql set search_path='' as $$
begin
 if new.amount_reversed<old.amount_reversed then raise exception using errcode='23514',message='Reversed transfer amount cannot decrease'; end if;
 return new;
end $$;
create trigger transfer_reversal_total before update on private.practitioner_transfers for each row execute function private.guard_transfer_reversal_total();
revoke all on function private.guard_transfer_reversal_total() from public,anon,authenticated;
grant update(amount_reversed) on private.practitioner_transfers to pitchside_api;
create table private.transfer_adjustments (
 id uuid primary key default gen_random_uuid(),
 transfer_id uuid not null references private.practitioner_transfers(id),
 event_id text unique references private.provider_events(id),
 recorded_by uuid references public.profiles(id),
 check(num_nonnulls(event_id,recorded_by)=1),
 previous_amount integer not null check(previous_amount>=0),
 cumulative_amount integer not null check(cumulative_amount>previous_amount),
 amount integer generated always as(cumulative_amount-previous_amount) stored,
 currency text not null check(currency='eur'),
 created_at timestamptz not null default clock_timestamp(),
 unique(transfer_id,cumulative_amount)
);
alter table private.transfer_adjustments enable row level security;
create policy transfer_adjustments_runtime on private.transfer_adjustments to pitchside_api using(true) with check(true);
revoke all on private.transfer_adjustments from public,anon,authenticated;
grant select,insert on private.transfer_adjustments to pitchside_api;
create function private.guard_transfer_adjustment() returns trigger language plpgsql set search_path='' as $$
begin
 if not exists(select 1 from private.practitioner_transfers t where t.id=new.transfer_id and t.submitted_at is not null and t.amount_reversed=new.previous_amount and new.cumulative_amount<=t.amount and t.currency=new.currency)
 then raise exception using errcode='23514',message='Transfer adjustment does not match its original instruction'; end if;
 return new;
end $$;
create trigger transfer_adjustment_binding before insert on private.transfer_adjustments for each row execute function private.guard_transfer_adjustment();
revoke all on function private.guard_transfer_adjustment() from public,anon,authenticated;
create or replace function private.can_read_transfer_notice(eid uuid,uid uuid) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from private.outbox e join private.practitioner_transfers t on t.id=e.resource_id
 join public.bookings b on b.id=t.booking_id join public.profiles p on p.id=uid
 where e.id=eid and e.resource_type='practitioner_transfer' and uid=any(e.recipient_ids)
 and e.metadata->>'revision'=t.revision::text and p.account_state='active' and p.verification_status<>'suspended'
 and ((e.event_type='transfer.submitted' and t.status='submitted' and t.amount_reversed=0 and uid=b.practitioner_id)
 or(e.event_type='transfer.failed' and t.status='held' and (uid=b.practitioner_id or p.is_admin))
 or(e.event_type='payout.reversed' and t.amount_reversed>0 and (uid=b.practitioner_id or p.is_admin))))
$$;

create or replace function public.can_read_notification(notification_id uuid) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from public.notifications n join private.outbox o on o.id=n.event_id join public.profiles p on p.id=n.user_id
 where n.id=notification_id and n.user_id=auth.uid() and case
 when o.event_type in('transfer.submitted','transfer.failed','payout.reversed') then private.can_read_transfer_notice(o.id,n.user_id)
 when o.event_type in('connect.ready','connect.action_required') then private.can_read_connect_notice(o.id,n.user_id)
 when o.event_type in('support.guest_message_received','support.guest_reply_sent') then private.can_read_guest_support_notice(o.id,n.user_id)
 when o.event_type='support.response_overdue' then private.can_read_support_overdue(o.id,n.user_id)
 when o.event_type in('support.case_assigned','support.case_status_changed') then private.can_read_support_notice(o.id,n.user_id)
 when o.event_type like 'ops.%' or o.event_type='support.contact_received' then n.user_id=any(o.recipient_ids) and p.is_admin and p.account_state='active' and p.verification_status<>'suspended'
 else true end)
$$;

create trigger live_transfer_adjustment_author before insert on private.transfer_adjustments for each row when(new.recorded_by is not null) execute function private.guard_live_account_write('recorded_by');
