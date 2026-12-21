-- Guest proof is scoped to one immutable contact address, never a profile/email join.
create table private.guest_support_challenges (
 id uuid primary key default gen_random_uuid(),
 request_id uuid not null unique,
 request_hash text not null check(request_hash ~ '^[a-f0-9]{64}$'),
 contact_id uuid references private.support_contacts(id) on delete cascade,
 consent_version text not null,
 created_at timestamptz not null default clock_timestamp(),
 expires_at timestamptz not null,
 failed_attempts integer not null default 0 check(failed_attempts between 0 and 5),
 verified_at timestamptz,
 revoked_at timestamptz,
 mail_status text not null check(mail_status in('queued','sending','accepted','ambiguous','failed','suppressed')),
 mail_attempts integer not null default 0 check(mail_attempts between 0 and 6),
 next_attempt_at timestamptz not null default clock_timestamp(),
 claim_token uuid,
 lease_expires_at timestamptz,
 send_started_at timestamptz,
 smtp_message_id text,
 smtp_content_hash text,
 check(expires_at>created_at),
 check(contact_id is not null or mail_status='suppressed')
);
create index guest_support_mail_due on private.guest_support_challenges(next_attempt_at,id) where mail_status='queued';
create index guest_support_contact on private.guest_support_challenges(contact_id,created_at);
create table private.guest_support_sessions (
 id uuid primary key default gen_random_uuid(),
 challenge_id uuid not null unique references private.guest_support_challenges(id) on delete cascade,
 secret_hash text not null unique check(secret_hash ~ '^[a-f0-9]{64}$'),
 created_at timestamptz not null default clock_timestamp(),
 expires_at timestamptz not null,
 revoked_at timestamptz,
 check(expires_at>created_at)
);
alter table private.guest_support_challenges enable row level security;
alter table private.guest_support_sessions enable row level security;
create policy guest_challenges_runtime on private.guest_support_challenges to pitchside_api using(true) with check(true);
create policy guest_sessions_runtime on private.guest_support_sessions to pitchside_api using(true) with check(true);
revoke all on private.guest_support_challenges,private.guest_support_sessions from public,anon,authenticated;
grant select,insert on private.guest_support_challenges,private.guest_support_sessions to pitchside_api;
grant update(failed_attempts,verified_at,revoked_at,mail_status,mail_attempts,next_attempt_at,claim_token,lease_expires_at,send_started_at,smtp_message_id,smtp_content_hash) on private.guest_support_challenges to pitchside_api;
grant update(revoked_at) on private.guest_support_sessions to pitchside_api;
