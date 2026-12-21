-- Fence duplicate invocations of the same publisher claim while retaining the
-- first evidence that this publication could already exist in the queue.
alter table private.outbox_publications add column started_claim_token uuid;
