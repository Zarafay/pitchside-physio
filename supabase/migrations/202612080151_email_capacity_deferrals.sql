-- Keep queue generations monotonic while excluding capacity waits from the
-- six-attempt provider failure budget. Rewinding attempts reuses old pointers.
alter table private.deliveries add column email_capacity_deferrals integer not null default 0
 check(email_capacity_deferrals>=0 and email_capacity_deferrals<=attempts);
comment on column private.deliveries.email_capacity_deferrals is
 'Pre-send quota waits only; attempts minus this count is the provider retry budget. Queue publication generations always use the monotonic attempts value.';
alter table private.email_publications drop constraint email_publications_delivery_attempt_check;
alter table private.email_publications add constraint email_publications_delivery_attempt_check check(delivery_attempt>=0);
