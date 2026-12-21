-- Bound and order the authenticated practitioner's application history.
create index applications_practitioner_history_idx
  on public.applications(practitioner_id, created_at desc, id desc);
