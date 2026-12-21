-- Independent refund-event coverage; existing payment scan history remains unchanged.
create table private.advert_refund_recovery_runs (
 id uuid primary key default gen_random_uuid(),
 account_id text not null check(account_id ~ '^acct_[A-Za-z0-9_]+$'),
 window_start bigint not null check(window_start>0),
 window_end bigint not null check(window_end>=window_start),
 cursor text check(cursor is null or cursor ~ '^evt_[A-Za-z0-9_]+$'),
 status text not null default 'pending' check(status in('pending','running','succeeded','failed','review')),
 claim_token uuid,lease_until timestamptz,
 pages integer not null default 0 check(pages>=0),
 events_seen integer not null default 0 check(events_seen>=0),
 events_imported integer not null default 0 check(events_imported>=0 and events_imported<=events_seen),
 failures integer not null default 0 check(failures>=0),
 retry_count integer not null default 0 check(retry_count>=0),
 error text check(error in('recovery_account_mismatch','recovery_retention_gap','recovery_fetch_or_validation_failed')),
 next_attempt_at timestamptz not null default clock_timestamp(),
 created_at timestamptz not null default clock_timestamp(),finished_at timestamptz,
 check((status='running')=(claim_token is not null and lease_until is not null)),
 check((status='succeeded')=(finished_at is not null))
);
create unique index advert_refund_recovery_one_open on private.advert_refund_recovery_runs((true)) where status<>'succeeded';
create index advert_refund_recovery_history on private.advert_refund_recovery_runs(created_at desc,id desc);
alter table private.advert_refund_recovery_runs enable row level security;
create policy advert_refund_scan_runtime on private.advert_refund_recovery_runs to pitchside_api using(true) with check(true);
revoke all on private.advert_refund_recovery_runs from public,anon,authenticated;
grant select,insert on private.advert_refund_recovery_runs to pitchside_api;
grant update(cursor,status,claim_token,lease_until,pages,events_seen,events_imported,failures,retry_count,error,next_attempt_at,finished_at) on private.advert_refund_recovery_runs to pitchside_api;
create function private.guard_advert_refund_recovery_run() returns trigger language plpgsql set search_path='' as $$
begin
 if (new.id,new.account_id,new.window_start,new.window_end,new.created_at) is distinct from (old.id,old.account_id,old.window_start,old.window_end,old.created_at)
 or new.pages<old.pages or new.events_seen<old.events_seen or new.events_imported<old.events_imported or new.retry_count<old.retry_count
 or (old.status='succeeded' and new is distinct from old) then
 raise exception 'Advert refund recovery coverage is immutable' using errcode='42501';
 end if;
 return new;
end $$;
create trigger advert_refund_recovery_run_binding before update on private.advert_refund_recovery_runs for each row execute function private.guard_advert_refund_recovery_run();

create table private.advert_refund_recovery_events (
 run_id uuid not null references private.advert_refund_recovery_runs on delete cascade,
 event_id text not null check(event_id ~ '^evt_[A-Za-z0-9_]+$'),
 event_created bigint not null check(event_created>=0),
 fingerprint text not null check(fingerprint ~ '^[a-f0-9]{64}$'),
 advert_event_id uuid references private.advert_refund_events,
 primary key(run_id,event_id)
);
alter table private.advert_refund_recovery_events enable row level security;
create policy advert_refund_scan_receipt_runtime on private.advert_refund_recovery_events to pitchside_api using(true) with check(true);
revoke all on private.advert_refund_recovery_events from public,anon,authenticated;
grant select,insert on private.advert_refund_recovery_events to pitchside_api;
create function private.guard_advert_refund_recovery_event() returns trigger language plpgsql set search_path='' as $$
begin
 if tg_op='UPDATE' then raise exception 'Advert refund recovery page receipt is immutable' using errcode='42501'; end if;
 if not exists(select 1 from private.advert_refund_recovery_runs r where r.id=new.run_id and r.status='running' and r.lease_until>clock_timestamp() and new.event_created between r.window_start and r.window_end
 and (new.advert_event_id is null or exists(select 1 from private.advert_refund_events e where e.id=new.advert_event_id
 and e.provider_event_id=new.event_id and e.event_created=new.event_created and e.fingerprint=new.fingerprint and e.platform_id=r.account_id))) then
 raise exception 'Advert refund recovery receipt binding mismatch' using errcode='23514';
 end if;
 return new;
end $$;
create trigger advert_refund_recovery_event_binding before insert or update on private.advert_refund_recovery_events for each row execute function private.guard_advert_refund_recovery_event();

create or replace function private.can_read_finance_notice(eid uuid,uid uuid) returns boolean
language sql stable security definer set search_path='' as $$
 select exists(select 1 from private.outbox e join public.profiles p on p.id=uid
 where e.id=eid and uid=any(e.recipient_ids) and p.account_state='active' and p.verification_status<>'suspended'
 and (e.resource_type<>'advert_refund_event' or (e.event_type='finance.reconciliation_mismatch' and exists(select 1 from private.advert_refund_events re where re.id=e.resource_id and re.status='review' and e.metadata->>'reason'=re.error)))
 and (e.resource_type<>'advert_provider_event' or e.event_type<>'finance.reconciliation_mismatch' or exists(select 1 from private.advert_provider_events pe where pe.id=e.resource_id and pe.status='review' and e.metadata->>'reason'=pe.error))
 and (e.resource_type<>'advert_review_resolution' or exists(select 1 from private.advert_review_resolutions r where r.id=e.resource_id and e.event_type='finance.advert_review_resolved' and e.metadata->>'advert_order_id'=r.order_id::text))
 and (e.resource_type<>'advert_creation_reconciliation' or exists(select 1 from private.advert_creation_reconciliations r join private.advert_payment_orders a on a.id=r.order_id
 where r.id=e.resource_id and e.event_type='finance.advert_creation_reconciled' and e.metadata->>'advert_order_id'=r.order_id::text and a.platform_id=r.platform_id and a.provider_object_id=r.object_id))
 and (e.resource_type<>'advert_refund_recovery_run' or exists(select 1 from private.advert_refund_recovery_runs r where r.id=e.resource_id
 and e.metadata->>'advert_refund_scan_id'=r.id::text and e.metadata->>'recovery_retry_count'=r.retry_count::text
 and ((e.event_type='finance.reconciliation_mismatch' and r.status in('failed','review'))
 or (e.event_type='finance.recovery_retried' and r.status in('pending','running'))
 or (e.event_type='finance.recovery_resumed' and r.status='succeeded'))))
 and (e.resource_type<>'advert_recovery_run' or exists(select 1 from private.advert_recovery_runs r where r.id=e.resource_id
 and e.metadata->>'advert_scan_id'=r.id::text and e.metadata->>'recovery_retry_count'=r.retry_count::text
 and ((e.event_type='finance.reconciliation_mismatch' and r.status in('failed','review'))
 or (e.event_type='finance.recovery_retried' and r.status in('pending','running'))
 or (e.event_type='finance.recovery_resumed' and r.status='succeeded'))))
 and (private.has_staff_permission(uid,'finance') or (
 e.event_type in('refund.requested','refund.processing','refund.succeeded','refund.failed','payment.cancellation_confirmed','payment.late_success_review')
 and e.resource_type='booking' and exists(select 1 from public.bookings b where b.id=e.resource_id and b.payer_id=uid))))
$$;
