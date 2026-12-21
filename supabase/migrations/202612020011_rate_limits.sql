create table private.rate_limit_buckets (
  key_hash text primary key check(key_hash ~ '^[a-f0-9]{64}$'),
  hits integer not null check(hits > 0),
  expires_at timestamptz not null
);
create index rate_limit_expiry on private.rate_limit_buckets(expires_at);
revoke all on private.rate_limit_buckets from public,anon,authenticated;
