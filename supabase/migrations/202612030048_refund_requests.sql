create table private.refund_requests (
 id uuid primary key,
 booking_id uuid not null references public.bookings,
 attempt_id uuid not null references private.payment_attempts,
 case_id uuid not null references public.cases,
 requested_by uuid not null references public.profiles,
 authorized_by uuid not null references public.profiles,
 amount integer not null check(amount>0),
 currency text not null check(currency='eur'),
 reason text not null check(length(reason) between 10 and 2000),
 account_id text check(account_id ~ '^acct_[A-Za-z0-9_]+$'),
 provider_refund_id text unique,
 status text not null default 'queued' check(status in('queued','dispatching','submitted','succeeded','failed','held')),
 claim_token uuid, lease_until timestamptz,
 first_attempt_at timestamptz,
 attempts integer not null default 0,
 failures integer not null default 0,
 revision integer not null default 1,
 error text,
 next_attempt_at timestamptz not null default now(),
 created_at timestamptz not null default now(),
 updated_at timestamptz not null default now(),
 check((status='dispatching')=(claim_token is not null and lease_until is not null)),
 check(status not in('submitted','succeeded','failed') or provider_refund_id is not null)
);
create unique index refund_requests_one_unresolved on private.refund_requests(booking_id)
 where status in('queued','dispatching','submitted','held');
create index refund_requests_history on private.refund_requests(booking_id,created_at desc,id desc);
create index refund_requests_work on private.refund_requests(next_attempt_at,created_at)
 where status in('queued','dispatching');
revoke all on private.refund_requests from public,anon,authenticated;
grant select,insert,update on private.refund_requests to pitchside_api;
