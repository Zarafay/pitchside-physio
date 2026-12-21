alter table private.refund_requests add column candidate_refund_id text
 check(candidate_refund_id ~ '^re_[A-Za-z0-9_]+$');
-- An operator-supplied lookup candidate is not a verified mapping. The worker
-- must retrieve it, verify account, request metadata, payment and amount, then
-- promote it to provider_refund_id. It never authorizes another create call.
