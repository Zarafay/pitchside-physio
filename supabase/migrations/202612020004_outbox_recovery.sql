alter table private.outbox add column next_attempt_at timestamptz not null default now();
alter table private.outbox add column dead_lettered_at timestamptz;
alter table private.outbox add column replay_count integer not null default 0;
create index outbox_ready on private.outbox(next_attempt_at,created_at)
where processed_at is null and dead_lettered_at is null;
