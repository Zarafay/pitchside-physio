create or replace function private.finish_email_capacity_observation(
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
 -- A write can wait for a relation/index lock after the initial lease check.
 -- Expiry here must roll back the observation, not merely return false.
 if o.lease_expires_at<=clock_timestamp() or o.started_at>clock_timestamp() then
  raise exception 'Email capacity observation claim expired' using errcode='40001';
 end if;
 return true;
end $$;
revoke all on function private.finish_email_capacity_observation(text,text,text,uuid,bigint,text,numeric,bigint,bigint) from public,anon,authenticated;
grant execute on function private.finish_email_capacity_observation(text,text,text,uuid,bigint,text,numeric,bigint,bigint) to pitchside_api;
