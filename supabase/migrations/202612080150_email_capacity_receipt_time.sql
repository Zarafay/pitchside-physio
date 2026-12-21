-- Return the timestamp of the actual inserted charge, including time spent waiting on ledger access.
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
 if not found or not p.enabled or p.observed_at>t or p.valid_until<=t or p.restore_not_before>t then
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

