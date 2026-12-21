alter table private.deliveries
  add column smtp_message_id text,
  add column smtp_recipient text,
  add column smtp_content_hash text,
  add column capture_id text,
  add column reconciled_at timestamptz,
  add column reconciled_by uuid references public.profiles(id);

-- Old ambiguous records have no trustworthy attempt snapshot. Do not infer it
-- from today's profile or a previous message with the same delivery ID.
alter table private.deliveries add constraint email_snapshot_complete check (
  (smtp_message_id is null and smtp_recipient is null and smtp_content_hash is null)
  or (smtp_message_id is not null and smtp_recipient is not null
      and smtp_content_hash is not null and smtp_content_hash ~ '^[a-f0-9]{64}$' and smtp_started_at is not null)
);
alter table private.deliveries add constraint email_reconciliation_complete check (
  (capture_id is null and reconciled_at is null and reconciled_by is null)
  or (capture_id is not null and reconciled_at is not null and reconciled_by is not null
      and status='accepted' and channel='email' and smtp_message_id is not null)
);
