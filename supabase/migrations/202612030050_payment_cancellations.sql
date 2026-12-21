alter table private.payment_attempts add column provider_account_id text
 check(provider_account_id ~ '^acct_[A-Za-z0-9_]+$');
create table private.payment_cancellations (
 id uuid primary key default gen_random_uuid(),
 attempt_id uuid not null unique references private.payment_attempts on delete cascade,
 booking_id uuid not null references public.bookings,
 account_id text check(account_id ~ '^acct_[A-Za-z0-9_]+$'),
 candidate_intent_id text check(candidate_intent_id ~ '^pi_[A-Za-z0-9_]+$'),
 authorized_by uuid references public.profiles,
 status text not null default 'queued' check(status in('queued','dispatching','canceled','held')),
 revision integer not null default 1,
 attempts integer not null default 0,
 failures integer not null default 0,
 claim_token uuid, lease_until timestamptz,
 next_attempt_at timestamptz not null default now(),
 error text,
 created_at timestamptz not null default now(),
 updated_at timestamptz not null default now(),
 check((status='dispatching')=(claim_token is not null and lease_until is not null))
);
create index payment_cancellations_work on private.payment_cancellations(next_attempt_at,created_at)
 where status in('queued','dispatching');
revoke all on private.payment_cancellations from public,anon,authenticated;
grant select,insert,update on private.payment_cancellations to pitchside_api;
