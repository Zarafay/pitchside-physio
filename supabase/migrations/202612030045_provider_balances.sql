-- Append-only observed provider facts. These are not platform refunds or payouts.
create table private.provider_balance_entries (
 id text primary key check(id ~ '^txn_[A-Za-z0-9_]+$'),
 dispute_id text not null references private.provider_disputes,
 amount bigint not null, fee bigint not null, net bigint not null,
 currency text not null check(currency ~ '^[a-z]{3}$'),
 provider_created bigint not null check(provider_created between 1 and 253402300799),
 reporting_category text not null check(reporting_category in('dispute','dispute_reversal')),
 observed_status text not null check(observed_status in('pending','available')),
 source_event_id text not null references private.provider_events,
 recorded_at timestamptz not null default now(),
 check(net::numeric=amount::numeric-fee::numeric),
 check((reporting_category='dispute' and amount<0) or (reporting_category='dispute_reversal' and amount>0)),
 check(abs(amount::numeric)<=9007199254740991 and abs(fee::numeric)<=9007199254740991 and abs(net::numeric)<=9007199254740991)
);
create index provider_balance_dispute_history on private.provider_balance_entries(dispute_id,provider_created,id);
revoke all on private.provider_balance_entries from public,anon,authenticated;
grant select,insert on private.provider_balance_entries to pitchside_api;
alter table private.provider_disputes add column balance_review_reason text;
alter table private.provider_events add column projection_version integer not null default 1 check(projection_version in(1,2));
