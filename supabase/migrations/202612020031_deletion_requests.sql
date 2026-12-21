-- Review intake is distinct from completed erasure. No completed status is
-- available until provider/object/retention cleanup has been implemented.
create table private.deletion_requests (
 id uuid primary key default gen_random_uuid(),
 user_id uuid not null references public.profiles on delete cascade,
 status text not null default 'requested' check(status in('requested','reviewing','held','cancelled')),
 version integer not null default 1 check(version>0),
 created_at timestamptz not null default clock_timestamp(),
 updated_at timestamptz not null default clock_timestamp(),
 review_due_at timestamptz not null default clock_timestamp()+interval '7 days',
 public_note text not null default '',
 internal_note text not null default '',
 reviewed_by uuid references public.profiles,
 check(length(public_note)<=500 and length(internal_note)<=2000)
);
create unique index deletion_one_active on private.deletion_requests(user_id) where status<>'cancelled';
create index deletion_review_queue on private.deletion_requests(review_due_at,id) where status<>'cancelled';
revoke all on private.deletion_requests from public,anon,authenticated;
grant select,insert,update,delete on private.deletion_requests to pitchside_api;
