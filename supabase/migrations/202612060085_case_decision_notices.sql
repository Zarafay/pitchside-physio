create table private.case_decisions (
 case_id uuid primary key references public.cases(id) on delete cascade,
 booking_id uuid not null references public.bookings(id) on delete cascade,
 category text not null check(category in('cancellation','dispute','no_show','refund_review')),
 decision text not null check(decision in('cancel_refund','resume')),
 review_version integer not null check(review_version>0),
 actor_id uuid not null references public.profiles(id),
 policy_version text not null check(length(policy_version) between 1 and 100),
 settlement_mode text not null check(settlement_mode='local_simulator'),
 created_at timestamptz not null default clock_timestamp()
);
alter table private.case_decisions enable row level security;
create policy case_decision_runtime on private.case_decisions to pitchside_api using(true) with check(true);
revoke all on private.case_decisions from public,anon,authenticated;
grant select,insert on private.case_decisions to pitchside_api;
