-- A faulty push intent must not monopolise fresh-work discovery.
create table private.push_plan_failures (
 delivery_id uuid primary key references private.deliveries(id) on delete cascade,
 attempts integer not null check(attempts between 1 and 6),
 next_attempt_at timestamptz not null check(isfinite(next_attempt_at)),
 created_at timestamptz not null default clock_timestamp(),
 updated_at timestamptz not null default clock_timestamp()
);
revoke all on private.push_plan_failures from public,anon,authenticated;
grant select,insert,update on private.push_plan_failures to pitchside_api;
