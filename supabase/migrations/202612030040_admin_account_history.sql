create index admin_history_jobs on public.jobs(owner_id,created_at desc,id desc);
create index admin_history_requester on public.bookings(requester_id,created_at desc,id desc);
create index admin_history_practitioner on public.bookings(practitioner_id,created_at desc,id desc);
create index admin_history_payer on public.bookings(payer_id,created_at desc,id desc);
create index admin_history_credentials on public.credentials(user_id,created_at desc,id desc);
