-- Club workspace history lookups; membership lookup already uses its composite PK.
create index admin_club_jobs on public.jobs(organisation_id,created_at desc,id desc);
create index admin_club_bookings on public.bookings(job_id,created_at desc,id desc);
create index admin_club_invitations on public.organisation_invites(organisation_id,created_at desc,id desc);
