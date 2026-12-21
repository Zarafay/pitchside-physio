-- Advert orders are distinct from fixture bookings and contain no card data or client secrets.
create table private.advert_payment_orders (
 id uuid primary key default gen_random_uuid(),
 job_id uuid not null references public.jobs(id),
 payer_id uuid not null references public.profiles(id),
 target_cycle integer not null check(target_cycle>0),
 job_version integer not null check(job_version>0),
 amount integer not null check(amount>0),
 currency text not null check(currency='eur'),
 duration_days integer not null check(duration_days between 1 and 366),
 policy_version text not null,
 requested_application_deadline timestamptz,
 provider text not null default 'stripe_test' check(provider='stripe_test'),
 platform_id text not null check(platform_id ~ '^acct_[A-Za-z0-9_]+$'),
 provider_object_id text unique check(provider_object_id ~ '^pi_[A-Za-z0-9_]+$'),
 status text not null default 'creating' check(status in('creating','pending','review_required','paid','published','cancelled')),
 provider_status text check(provider_status in('requires_payment_method','requires_confirmation','requires_action','processing','succeeded','canceled')),
 review_reason text check(review_reason in('response_mismatch','idempotency_window_expired')),
 create_started_at timestamptz,
 claim_token uuid,
 lease_until timestamptz,
 created_at timestamptz not null default clock_timestamp(),
 updated_at timestamptz not null default clock_timestamp(),
 unique(job_id,target_cycle),
 check((claim_token is null)=(lease_until is null))
);
alter table private.advert_payment_orders enable row level security;
create policy advert_orders_runtime on private.advert_payment_orders to pitchside_api using(true) with check(true);
revoke all on private.advert_payment_orders from public,anon,authenticated;
grant select,insert on private.advert_payment_orders to pitchside_api;
grant update(provider_object_id,status,provider_status,review_reason,create_started_at,claim_token,lease_until,updated_at) on private.advert_payment_orders to pitchside_api;
create function private.guard_advert_order_binding() returns trigger language plpgsql set search_path='' as $$
begin
 if (new.id,new.job_id,new.payer_id,new.target_cycle,new.job_version,new.amount,new.currency,new.duration_days,new.policy_version,new.requested_application_deadline,new.provider,new.platform_id,new.created_at)
 is distinct from (old.id,old.job_id,old.payer_id,old.target_cycle,old.job_version,old.amount,old.currency,old.duration_days,old.policy_version,old.requested_application_deadline,old.provider,old.platform_id,old.created_at)
 or (old.provider_object_id is not null and new.provider_object_id is distinct from old.provider_object_id)
 or (old.create_started_at is not null and new.create_started_at is distinct from old.create_started_at) then
 raise exception 'Advert order identity is immutable' using errcode='42501';
 end if;
 return new;
end $$;
create trigger advert_order_binding before update on private.advert_payment_orders for each row execute function private.guard_advert_order_binding();
