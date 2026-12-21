-- Short-lived self-service snapshots. Never exposed through the client Data API.
create table private.account_exports(
 id uuid primary key default gen_random_uuid(),
 user_id uuid not null references public.profiles on delete cascade,
 request_key uuid not null,
 payload text,
 sha256 text not null,
 size_bytes integer not null check(size_bytes between 1 and 8388608),
 created_at timestamptz not null default clock_timestamp(),
 expires_at timestamptz not null default clock_timestamp()+interval '30 minutes',
 unique(user_id,request_key),
 check(expires_at>created_at)
);
create index account_exports_owner on private.account_exports(user_id,created_at desc);
create index account_exports_expiry on private.account_exports(expires_at) where payload is not null;
revoke all on private.account_exports from public,anon,authenticated;
grant select,insert,update,delete on private.account_exports to pitchside_api;
