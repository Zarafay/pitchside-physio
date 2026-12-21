create table private.document_scans (
  credential_id uuid primary key references public.credentials(id) on delete cascade,
  storage_path text not null unique,
  sha256 text check(sha256 ~ '^[a-f0-9]{64}$'),
  size_bytes integer check(size_bytes between 1 and 10485760),
  mime text check(mime in ('application/pdf','image/png','image/jpeg')),
  status text not null default 'queued' check(status in ('queued','scanning','clean','blocked','failed')),
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  claim_token uuid,
  lease_expires_at timestamptz,
  engine text,
  error_code text,
  completed_at timestamptz,
  created_at timestamptz not null default now()
);
create index document_scan_queue_idx on private.document_scans(next_attempt_at,created_at)
  where status in ('queued','scanning');
insert into private.document_scans(credential_id,storage_path)
  select id,storage_path from public.credentials where storage_path is not null;
grant select,insert,update on private.document_scans to pitchside_api;
