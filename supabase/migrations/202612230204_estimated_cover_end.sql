-- Keep a finite scheduling window for availability, reminders and settlement.
alter table public.jobs add column if not exists end_estimated boolean not null default false;
