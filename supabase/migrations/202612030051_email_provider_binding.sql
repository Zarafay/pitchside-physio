-- Preserve the transport and sending identity across retries. Provider receipts
-- must never be reconciled using a different environment's local mailbox.
alter table private.deliveries
  add column email_provider text,
  add column email_provider_scope text,
  add constraint email_provider_binding check (
    (email_provider is null and email_provider_scope is null)
    or (email_provider in ('mailpit','ses') and channel='email'
        and email_provider_scope is not null
        and length(email_provider_scope) between 1 and 1024)
  );

update private.deliveries set email_provider='mailpit',email_provider_scope='local'
  where channel='email' and smtp_started_at is not null;

create index deliveries_email_provider_queue
  on private.deliveries(email_provider,next_attempt_at,created_at)
  where channel='email' and status='queued';
