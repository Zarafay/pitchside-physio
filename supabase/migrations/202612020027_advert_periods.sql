-- Keep the effective application cutoff for existing clients. The requested
-- cutoff and paid period are separate, so editing cannot buy extra exposure.
alter table public.jobs add column requested_application_deadline timestamptz,
  add column advert_expires_at timestamptz,
  add column advert_cycle integer not null default 0 check(advert_cycle>=0);
update public.jobs set advert_expires_at=application_deadline,advert_cycle=1
  where cover_type<>'fixture' and application_deadline is not null;
create index advert_expiry_queue_idx on public.jobs(application_deadline,id)
  where cover_type<>'fixture' and status='open' and removed_at is null;
