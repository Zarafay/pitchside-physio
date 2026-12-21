-- Safe diagnostic references contain no provider account/role, admission IDs,
-- payloads or credentials. Owner policy configuration enables expected monitoring.
alter table private.email_capacity_limits add column id uuid not null default gen_random_uuid() unique;
alter table private.email_capacity_limits add column created_at timestamptz not null default clock_timestamp();
alter table private.email_capacity_limits add column monitoring_enabled boolean not null default false;
update private.email_capacity_limits p set monitoring_enabled=true where exists(select 1 from private.email_capacity_observers o where (o.account_id,o.region)=(p.account_id,p.region));
alter table private.operational_incidents drop constraint operational_incidents_component_check;
alter table private.operational_incidents add constraint operational_incidents_component_check check(component in('outbox','email','guest_email','auth_email','email_capacity','push','worker','backup','security','bank_payout'));

create function private.email_capacity_diagnostics(target uuid default null,take_lock boolean default false)
returns table(id uuid,region text,created_at timestamptz,enabled boolean,monitoring_enabled boolean,
 availability text,observer_state text,observed_at timestamptz,valid_until timestamptz,restore_hold boolean,
 next_attempt_at timestamptz,last_success_at timestamptz,last_failure_at timestamptz,error_code text,
 consecutive_failures integer,refresh_seconds integer,freshness_seconds integer,
 effective_rate bigint,effective_daily bigint,local_daily bigint,provider_daily bigint,
 auth_daily_remaining bigint,essential_daily_remaining bigint,discovery_daily_remaining bigint,
 auth_rate_remaining bigint,essential_rate_remaining bigint,discovery_rate_remaining bigint)
language plpgsql security definer set search_path='' as $$
begin
 if take_lock then
  if target is null then raise exception 'One capacity reference required for monitoring'; end if;
  -- Shared policy lock order with the observer, configuration and send boundary.
  perform 1 from private.email_capacity_limits p where p.id=target for update;
 end if;
 return query
 with clock as materialized(select clock_timestamp() t), facts as (
  select p.*,o.account_id observer_account,o.next_attempt_at,o.last_success_at,o.last_failure_at,o.error_code,o.consecutive_failures,
   o.refresh_seconds,o.freshness_seconds,o.claim_token,o.lease_expires_at,
   c.t,least(p.max_per_second,floor(p.observed_max_second)::bigint) rate,
   least(p.max_per_day,p.observed_max_day) daily,
   u.local_day,u.nonauth_day,u.discovery_day,u.local_rate,u.nonauth_rate,u.discovery_rate
  from private.email_capacity_limits p cross join clock c
  left join private.email_capacity_observers o on (o.account_id,o.region)=(p.account_id,p.region)
  cross join lateral(select count(*) local_day,count(*) filter(where a.work_class<>'auth') nonauth_day,
   count(*) filter(where a.work_class='discovery') discovery_day,
   count(*) filter(where a.admitted_at>c.t-interval '1 second') local_rate,
   count(*) filter(where a.admitted_at>c.t-interval '1 second' and a.work_class<>'auth') nonauth_rate,
   count(*) filter(where a.admitted_at>c.t-interval '1 second' and a.work_class='discovery') discovery_rate
   from private.email_capacity_admissions a where (a.account_id,a.region)=(p.account_id,p.region) and a.admitted_at>c.t-interval '24 hours') u
  where target is null or p.id=target
 ), remaining as (
  select f.*,
   greatest(0,f.daily-f.observed_sent_day-f.local_day) auth_day,
   greatest(0,least(f.daily-f.observed_sent_day-f.local_day,f.daily-f.auth_reserved_day-f.observed_sent_day-f.nonauth_day)) essential_day,
   greatest(0,least(f.daily-f.observed_sent_day-f.local_day,f.daily-f.auth_reserved_day-f.essential_reserved_day-f.observed_sent_day-f.discovery_day)) discovery_remaining,
   greatest(0,f.rate-f.local_rate) auth_rate,
   greatest(0,least(f.rate-f.local_rate,f.rate-f.auth_reserved_second-f.nonauth_rate)) essential_rate,
   greatest(0,least(f.rate-f.local_rate,f.rate-f.auth_reserved_second-f.essential_reserved_second-f.discovery_rate)) discovery_rate_remaining
  from facts f
 ) select r.id,r.region,r.created_at,r.enabled,r.monitoring_enabled,
  case when not r.enabled then 'disabled' when r.restore_not_before>r.t then 'restore_hold'
   when not r.observation_usable then coalesce(r.error_code,'awaiting_observation')
   when r.observed_at>r.t then 'clock_invalid' when r.valid_until<=r.t then 'stale'
   when r.auth_day=0 then 'daily_exhausted' when r.rate=0 then 'rate_unavailable'
   when r.auth_rate=0 then 'rate_limited' else 'available' end,
  case when not r.monitoring_enabled then 'not_configured'
   when r.observer_account is null then 'missing'
   when r.claim_token is not null and r.lease_expires_at<=r.t then 'expired'
   when r.next_attempt_at+interval '30 seconds'<=r.t and (r.claim_token is null or r.lease_expires_at<=r.t) then 'overdue'
   when r.error_code is not null then 'failed'
   when r.claim_token is not null then 'checking'
   when r.last_success_at is null then 'awaiting' else 'healthy' end,
  r.observed_at,r.valid_until,r.restore_not_before>r.t,r.next_attempt_at,r.last_success_at,r.last_failure_at,r.error_code,
  coalesce(r.consecutive_failures,0),r.refresh_seconds,r.freshness_seconds,
  r.rate,r.daily,r.local_day,r.observed_sent_day,r.auth_day,r.essential_day,r.discovery_remaining,
  r.auth_rate,r.essential_rate,r.discovery_rate_remaining
 from remaining r;
end $$;
revoke all on function private.email_capacity_diagnostics(uuid,boolean) from public,anon,authenticated,supabase_auth_admin;
grant execute on function private.email_capacity_diagnostics(uuid,boolean) to pitchside_api;

create function private.email_capacity_monitor_targets() returns table(id uuid)
language sql security definer set search_path='' as $$
 select id from private.email_capacity_limits where enabled and monitoring_enabled order by id
$$;
revoke all on function private.email_capacity_monitor_targets() from public,anon,authenticated,supabase_auth_admin;
grant execute on function private.email_capacity_monitor_targets() to pitchside_api;
