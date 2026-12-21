alter table private.email_capacity_limits add column observation_usable boolean not null default true;
create table private.email_capacity_observers (
 account_id text not null, region text not null,
 role_name text not null check(role_name ~ '^[A-Za-z0-9+=,.@_-]{1,64}$'),
 refresh_seconds integer not null check(refresh_seconds between 30 and 300),
 freshness_seconds integer not null check(freshness_seconds between 60 and 900 and freshness_seconds>refresh_seconds),
 revision bigint not null default 0 check(revision>=0),
 claim_token uuid, lease_expires_at timestamptz, started_at timestamptz,
 next_attempt_at timestamptz not null default clock_timestamp(),
 last_success_at timestamptz, last_failure_at timestamptz,
 consecutive_failures integer not null default 0 check(consecutive_failures between 0 and 100),
 error_code text check(error_code in('identity_mismatch','unavailable','invalid_response','sending_disabled','sandbox')),
 primary key(account_id,region),
 foreign key(account_id,region) references private.email_capacity_limits(account_id,region) on delete cascade,
 check((claim_token is null)=(lease_expires_at is null)),
 check(claim_token is null or started_at is not null)
);
revoke all on private.email_capacity_observers from public,anon,authenticated,pitchside_api;
comment on table private.email_capacity_observers is 'Fenced account/region quota refresh; contains no AWS credentials or provider response payloads.';

create function private.claim_email_capacity_observation(aid text,reg text,expected_role text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare o private.email_capacity_observers%rowtype; t timestamptz; token uuid;
begin
 -- Match admission/configuration lock order: policy, then observer.
 perform 1 from private.email_capacity_limits where account_id=aid and region=reg for update;
 if not found then return null; end if;
 select * into o from private.email_capacity_observers where account_id=aid and region=reg for update;
 t:=clock_timestamp();
 if not found or expected_role is distinct from o.role_name or o.next_attempt_at>t
 or (o.claim_token is not null and o.lease_expires_at>t) then return null; end if;
 token:=gen_random_uuid();
 update private.email_capacity_observers set revision=revision+1,claim_token=token,
 started_at=t,lease_expires_at=t+interval '30 seconds'
 where account_id=aid and region=reg returning * into o;
 return jsonb_build_object('claim_token',token,'revision',o.revision,'started_at',t);
end $$;

create function private.finish_email_capacity_observation(
 aid text,reg text,expected_role text,token uuid,expected_revision bigint,
 outcome text,rate numeric,day_max bigint,day_sent bigint
) returns boolean language plpgsql security definer set search_path='' as $$
declare o private.email_capacity_observers%rowtype; t timestamptz; valid_read boolean;
begin
 if outcome is null or outcome not in('ok','identity_mismatch','unavailable','invalid_response','sending_disabled','sandbox') then return false; end if;
 valid_read:=outcome in('ok','sending_disabled','sandbox');
 if valid_read and (rate is null or day_max is null or day_sent is null
 or not(rate between 0 and 1000000) or day_max not between 0 and 1000000000
 or day_sent not between 0 and 1000000000) then return false; end if;
 if not valid_read and (rate is not null or day_max is not null or day_sent is not null) then return false; end if;
 perform 1 from private.email_capacity_limits where account_id=aid and region=reg for update;
 if not found then return false; end if;
 select * into o from private.email_capacity_observers where account_id=aid and region=reg for update;
 t:=clock_timestamp();
 if not found or o.claim_token is null or o.claim_token is distinct from token
 or o.revision is distinct from expected_revision or o.role_name is distinct from expected_role
 or o.lease_expires_at<=t or o.started_at>t then return false; end if;
 if valid_read then
  update private.email_capacity_limits set observed_max_second=rate,observed_max_day=day_max,
  observed_sent_day=day_sent,observed_at=o.started_at,
  valid_until=o.started_at+make_interval(secs=>o.freshness_seconds),observation_usable=(outcome='ok')
  where account_id=aid and region=reg;
 else
  -- Keep the actual last observation timestamps/numbers; failure is not fresh data.
  update private.email_capacity_limits set observation_usable=false where account_id=aid and region=reg;
 end if;
 update private.email_capacity_observers set claim_token=null,lease_expires_at=null,
 last_success_at=case when valid_read then t else last_success_at end,
 last_failure_at=case when outcome<>'ok' then t else last_failure_at end,
 consecutive_failures=case when outcome='ok' then 0 else least(100,consecutive_failures+1) end,
 error_code=case when outcome='ok' then null else outcome end,
 next_attempt_at=t+make_interval(secs=>case when outcome='ok' then refresh_seconds else least(300,refresh_seconds*power(2,least(3,consecutive_failures))::integer) end)
 where account_id=aid and region=reg;
 return true;
end $$;
revoke all on function private.claim_email_capacity_observation(text,text,text),private.finish_email_capacity_observation(text,text,text,uuid,bigint,text,numeric,bigint,bigint) from public,anon,authenticated;
grant execute on function private.claim_email_capacity_observation(text,text,text),private.finish_email_capacity_observation(text,text,text,uuid,bigint,text,numeric,bigint,bigint) to pitchside_api;

-- A failed/stale observer must never refresh permission to send.
create or replace function private.reserve_email_capacity_internal(
 aid text, reg text, source text, sid uuid, attempt uuid, lane text
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
 p private.email_capacity_limits%rowtype;
 prior private.email_capacity_admissions%rowtype;
 t timestamptz;
 rate_limit bigint; day_limit bigint;
 used_rate bigint; nonauth_rate bigint; discovery_rate bigint;
 used_day bigint; nonauth_day bigint; discovery_day bigint;
 earliest_rate timestamptz;
begin
 if aid is null or reg is null or sid is null or attempt is null
 or source is null or lane is null or source not in('notification','auth')
 or lane not in('auth','essential','discovery') or (source='auth')<>(lane='auth') then
  return jsonb_build_object('outcome','invalid');
 end if;
 -- Serializes every worker/configuration set for this provider quota identity.
 select * into p from private.email_capacity_limits
 where account_id=aid and region=reg for update;
 t:=clock_timestamp();
 if not found or not p.enabled or not p.observation_usable or p.observed_at>t or p.valid_until<=t or p.restore_not_before>t then
  return jsonb_build_object('outcome','deferred','reason','quota_unavailable','retry_at',t+interval '30 seconds');
 end if;
 select * into prior from private.email_capacity_admissions where attempt_id=attempt;
 if found then
  if prior.account_id<>aid or prior.region<>reg or prior.source_kind<>source or prior.source_id<>sid or prior.work_class<>lane then
   return jsonb_build_object('outcome','invalid');
  end if;
  -- Never authorize a second provider call for an already charged attempt.
  return jsonb_build_object('outcome','already_started');
 end if;
 rate_limit:=least(p.max_per_second,floor(p.observed_max_second)::bigint);
 day_limit:=least(p.max_per_day,p.observed_max_day);
 select count(*) filter(where admitted_at>t-interval '1 second'),
        count(*) filter(where admitted_at>t-interval '1 second' and work_class<>'auth'),
        count(*) filter(where admitted_at>t-interval '1 second' and work_class='discovery'),
        count(*),count(*) filter(where work_class<>'auth'),count(*) filter(where work_class='discovery'),
        min(admitted_at) filter(where admitted_at>t-interval '1 second')
 into used_rate,nonauth_rate,discovery_rate,used_day,nonauth_day,discovery_day,earliest_rate
 from private.email_capacity_admissions where account_id=aid and region=reg and admitted_at>t-interval '24 hours';
 if used_day+p.observed_sent_day+1>day_limit
 or (lane<>'auth' and nonauth_day+p.observed_sent_day+1>day_limit-p.auth_reserved_day)
 or (lane='discovery' and discovery_day+p.observed_sent_day+1>day_limit-p.auth_reserved_day-p.essential_reserved_day) then
  return jsonb_build_object('outcome','deferred','reason','daily','retry_at',t+interval '60 seconds');
 end if;
 if used_rate+1>rate_limit
 or (lane<>'auth' and nonauth_rate+1>rate_limit-p.auth_reserved_second)
 or (lane='discovery' and discovery_rate+1>rate_limit-p.auth_reserved_second-p.essential_reserved_second) then
  return jsonb_build_object('outcome','deferred','reason','rate','retry_at',greatest(t+interval '250 milliseconds',coalesce(earliest_rate+interval '1 second',t+interval '1 second')));
 end if;
 insert into private.email_capacity_admissions(attempt_id,account_id,region,source_kind,source_id,work_class,admitted_at)
 values(attempt,aid,reg,source,sid,lane,clock_timestamp()) returning admitted_at into t;
 -- Table/index contention can outlive the verified observation. Roll back
 -- the charge rather than authorizing a send against stale provider data.
 if p.valid_until<=clock_timestamp() then raise exception 'Email capacity observation expired' using errcode='40001'; end if;
 return jsonb_build_object('outcome','allowed','admitted_at',t);
end $$;
revoke all on function private.reserve_email_capacity_internal(text,text,text,uuid,uuid,text) from public,anon,authenticated,pitchside_api;

