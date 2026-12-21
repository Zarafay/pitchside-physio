-- Re-evaluate a closed job when settlement writes the same status again. A
-- previous closure must never hide the later cancellation of a live booking.
drop trigger replacement_job_transition on public.jobs;
create trigger replacement_job_transition after update of status on public.jobs
 for each row execute function private.replacement_job_transition();
