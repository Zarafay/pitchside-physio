alter table private.deliveries
  add column claim_token uuid,
  add column claimed_at timestamptz,
  add column lease_expires_at timestamptz,
  add column smtp_started_at timestamptz;
-- Old claims have no ownership evidence; never automatically resend them.
update private.deliveries set status='ambiguous',
  error='Legacy worker claim has no lease; reconcile before retry'
  where status='sending';
alter table private.deliveries add constraint sending_requires_lease
  check(status<>'sending' or (claim_token is not null and claimed_at is not null and lease_expires_at is not null));
create index deliveries_expired_lease on private.deliveries(lease_expires_at)
  where status='sending';
