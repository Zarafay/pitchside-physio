-- Calendar-bounded admin reports retain indexed timestamptz predicates.
create index profiles_created_reporting on public.profiles(created_at);
create index jobs_created_reporting on public.jobs(created_at);
create index bookings_created_reporting on public.bookings(created_at);
create index bookings_paid_job_reporting on public.bookings(job_id) where identity_revealed_at is not null;
