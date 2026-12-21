create table private.payer_requests (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references public.jobs on delete cascade,
  proposer_id uuid not null references public.profiles,
  proposed_payer_id uuid not null references public.profiles,
  previous_payer_id uuid not null references public.profiles,
  job_version integer not null check(job_version>0),
  status text not null default 'pending' check(status in ('pending','accepted','declined','cancelled','superseded','expired')),
  expires_at timestamptz not null,
  responded_at timestamptz,
  created_at timestamptz not null default now(),
  check(expires_at>created_at),
  check((status='pending')=(responded_at is null))
);
create unique index payer_request_pending_job on private.payer_requests(job_id) where status='pending';
create index payer_requests_recipient on private.payer_requests(proposed_payer_id,created_at desc);
create index payer_requests_accepted on private.payer_requests(job_id,proposed_payer_id,job_version) where status='accepted';
revoke all on private.payer_requests from public,anon,authenticated;
grant select,insert,update on private.payer_requests to pitchside_api;
