alter table public.jobs add column removed_at timestamptz,
  add column removed_by uuid references public.profiles,
  add column removal_reason text;
alter table public.jobs add constraint job_removal_record check (
  (removed_at is null and removed_by is null and removal_reason is null)
  or (removed_at is not null and removed_by is not null and length(removal_reason)>=10)
);
create index jobs_admin_created on public.jobs(created_at desc,id desc);
create index bookings_admin_created on public.bookings(created_at desc,id desc);
