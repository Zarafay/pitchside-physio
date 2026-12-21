create table private.provider_disputes (
 id text primary key check(id like 'du_%'),
 attempt_id uuid not null references private.payment_attempts,
 case_id uuid not null unique references public.cases,
 charge_id text not null,
 amount integer not null check(amount>0),currency text not null check(currency='eur'),
 status text not null check(status in('warning_needs_response','warning_under_review','warning_closed','needs_response','under_review','appeal_needs_response','appeal_under_review','won','lost','prevented')),
 evidence_due_at timestamptz,
 revision integer not null default 1,
 last_event_at bigint not null,
 last_event_id text not null,
 created_at timestamptz not null default now(),updated_at timestamptz not null default now()
);
create index provider_disputes_attempt on private.provider_disputes(attempt_id);
create index provider_disputes_deadline on private.provider_disputes(evidence_due_at) where status in('needs_response','warning_needs_response','appeal_needs_response');
revoke all on private.provider_disputes from public,anon,authenticated;
grant select,insert,update on private.provider_disputes to pitchside_api;
