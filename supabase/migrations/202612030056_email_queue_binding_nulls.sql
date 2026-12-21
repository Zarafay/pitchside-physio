-- CHECK treats UNKNOWN as passing; make a missing provider explicitly false.
alter table private.deliveries drop constraint email_queue_binding;
alter table private.deliveries add constraint email_queue_binding check (
 email_queue_scope is null or (channel='email' and email_provider is not distinct from 'ses' and email_provider_scope is not null and length(email_queue_scope) between 1 and 1024)
);
