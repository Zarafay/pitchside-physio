alter table public.reschedule_requests
 add column proposal_version integer,
 add column base_schedule_version integer,
 add column original_arrival_at timestamptz,
 add column original_starts_at timestamptz,
 add column proposed_arrival_at timestamptz,
 add column expires_at timestamptz,
 add column responded_at timestamptz,
 add column expiry_reason text check(expiry_reason in ('deadline','booking_changed','authority_changed')),
 add column policy_version text not null default 'legacy-unversioned';
with numbered as (select id,row_number() over(partition by booking_id order by created_at,id)::int as n from public.reschedule_requests)
 update public.reschedule_requests r set proposal_version=n.n from numbered n where n.id=r.id;
-- Only open legacy proposals acquire a deadline. Do not invent historical
-- deadlines or versions for decisions made before this migration.
update public.reschedule_requests r set base_schedule_version=b.schedule_version,
 original_arrival_at=b.starts_at,original_starts_at=j.starts_at,
 proposed_arrival_at=r.starts_at-(j.starts_at-j.arrival_at),
 expires_at=least(r.created_at+interval '24 hours',b.starts_at,r.starts_at-(j.starts_at-j.arrival_at)),
 policy_version='draft-v2-legacy-backfill'
 from public.bookings b join public.jobs j on j.id=b.job_id where r.booking_id=b.id and r.status='pending';
-- Defensive upgrade for older installations containing duplicate open rows.
update public.reschedule_requests r set status='expired',responded_at=now(),expiry_reason='booking_changed'
 where r.status='pending' and exists(select 1 from public.reschedule_requests newer where newer.booking_id=r.booking_id and newer.status='pending' and newer.proposal_version>r.proposal_version);
alter table public.reschedule_requests alter column proposal_version set not null;
alter table public.reschedule_requests add constraint reschedule_status check(status in ('pending','accepted','declined','expired'));
alter table public.reschedule_requests add constraint reschedule_live_snapshot check(status<>'pending' or
 (base_schedule_version is not null and original_arrival_at is not null and original_starts_at is not null and proposed_arrival_at is not null and expires_at is not null and expires_at<=original_arrival_at and expires_at<=proposed_arrival_at));
create unique index reschedule_one_pending on public.reschedule_requests(booking_id) where status='pending';
create unique index reschedule_generation on public.reschedule_requests(booking_id,proposal_version);
create index reschedule_due on public.reschedule_requests(expires_at,booking_id) where status='pending';
