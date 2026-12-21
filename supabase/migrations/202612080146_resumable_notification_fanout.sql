-- Recipient keys survive removals from recipient_ids during account closure.
-- attempts remains the publication generation; successful batches must advance
-- it too. A separate failure budget prevents large healthy events being held.
alter table private.outbox
 add column fanout_after uuid,
 add column fanout_batches integer not null default 0 check(fanout_batches>=0),
 add column fanout_failures integer not null default 0 check(fanout_failures between 0 and 6),
 add column fanout_updated_at timestamptz;
update private.outbox set fanout_failures=least(greatest(attempts,0),6)
 where processed_at is null and error in ('UNKNOWN_EVENT','FANOUT_FAILED');
create index outbox_fanout_turn on private.outbox(queue_scope,coalesce(fanout_updated_at,created_at),id)
 where processed_at is null and dead_lettered_at is null;
comment on column private.outbox.fanout_after is
 'Private recipient high-water key, not a recipient grant. Recheck live authority and preferences on each batch and dispatch. Retention review required with the outbox record.';
