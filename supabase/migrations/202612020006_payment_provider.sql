alter table public.bookings add column payment_provider text not null default 'local_simulator'
  check(payment_provider in ('local_simulator','stripe_test'));
alter table public.bookings add column identity_revealed_at timestamptz;
update public.bookings set identity_revealed_at=created_at where payment_status in ('paid','refunded','partially_refunded');
alter table public.bookings drop constraint bookings_payment_status_check;
alter table public.bookings add constraint bookings_payment_status_check check(payment_status in ('pending','processing','paid','failed','refunded','partially_refunded','review_required'));
create table private.payment_attempts (
 id uuid primary key default gen_random_uuid(),booking_id uuid not null references public.bookings,
 provider text not null default 'stripe_test' check(provider='stripe_test'),
 provider_object_id text unique,amount integer not null check(amount>0),currency text not null check(currency='eur'),
 status text not null default 'creating' check(status in ('creating','requires_payment_method','requires_action','processing','succeeded','failed','canceled','review_required')),
 last_event_at bigint not null default 0,review_reason text,created_at timestamptz not null default now(),updated_at timestamptz not null default now(),
 unique(booking_id,provider)
);
create table private.provider_events (
 id text primary key,event_type text not null,object_id text not null,payment_intent_id text,
 event_created bigint not null,fingerprint text not null,payload jsonb not null,
 status text not null default 'pending' check(status in ('pending','processed','ignored','review')),
 attempts integer not null default 0,next_attempt_at timestamptz not null default now(),error text,
 received_at timestamptz not null default now(),processed_at timestamptz
);
create index provider_events_pending on private.provider_events(next_attempt_at) where status='pending';
create table private.provider_refunds (
 provider_refund_id text primary key,attempt_id uuid not null references private.payment_attempts,
 amount integer not null check(amount>0),status text not null,last_event_at bigint not null,
 created_at timestamptz not null default now()
);
revoke all on all tables in schema private from public,anon,authenticated;
