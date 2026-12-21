-- Email owns one parent lease; push owns independent per-device leases.
alter table private.deliveries drop constraint sending_requires_lease;
alter table private.deliveries add constraint sending_requires_lease
 check(channel='push' or status<>'sending' or (claim_token is not null and claimed_at is not null and lease_expires_at is not null));
alter table private.push_jobs add constraint push_sending_requires_lease
 check(status<>'sending' or (claim_token is not null and lease_expires_at is not null));
