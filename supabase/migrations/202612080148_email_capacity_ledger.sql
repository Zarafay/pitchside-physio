-- Account/region admission, independent of configuration sets and queue names.
-- This foundation is not yet wired into SES or Supabase Auth dispatch.
create table private.email_capacity_limits (
 account_id text not null check(account_id ~ '^[0-9]{12}$'),
 region text not null check(region ~ '^[a-z]{2}-[a-z]+-[0-9]$'),
 enabled boolean not null default false,
 max_per_second integer not null check(max_per_second between 1 and 1000000),
 max_per_day bigint not null check(max_per_day between 1 and 1000000000),
 auth_reserved_second integer not null check(auth_reserved_second>=0),
 essential_reserved_second integer not null check(essential_reserved_second>=0),
 auth_reserved_day bigint not null check(auth_reserved_day>=0),
 essential_reserved_day bigint not null check(essential_reserved_day>=0),
 observed_max_second numeric not null check(observed_max_second>=0),
 observed_max_day bigint not null check(observed_max_day>=0),
 observed_sent_day bigint not null check(observed_sent_day>=0),
 observed_at timestamptz not null,
 valid_until timestamptz not null,
 restore_not_before timestamptz not null default '-infinity',
 primary key(account_id,region),
 check(auth_reserved_second+essential_reserved_second<=max_per_second),
 check(auth_reserved_day+essential_reserved_day<=max_per_day),
 check(valid_until>observed_at and valid_until<=observed_at+interval '15 minutes')
);
create table private.email_capacity_admissions (
 attempt_id uuid primary key,
 account_id text not null,
 region text not null,
 source_kind text not null check(source_kind in('notification','auth')),
 source_id uuid not null,
 work_class text not null check(work_class in('auth','essential','discovery')),
 admitted_at timestamptz not null default clock_timestamp(),
 foreign key(account_id,region) references private.email_capacity_limits(account_id,region),
 check((source_kind='auth')=(work_class='auth'))
);
create index email_capacity_window on private.email_capacity_admissions(account_id,region,admitted_at) include(work_class);
comment on table private.email_capacity_admissions is
 'Conservative one-recipient send-boundary charges; no OTP, message, email address or provider payload. Source deletion must not erase recent quota usage.';
comment on column private.email_capacity_limits.observed_sent_day is
 'Conservative provider-observed floor, added to local charges. This may double count known local sends; it never subtracts unverifiable external usage.';
revoke all on private.email_capacity_limits,private.email_capacity_admissions from public,anon,authenticated,pitchside_api;

-- Internal kernel: only owner context may choose a class. Runtime wrappers must
-- derive source/class and fence the actual claim before invoking it.
create function private.reserve_email_capacity_internal(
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
 values(attempt,aid,reg,source,sid,lane,t);
 return jsonb_build_object('outcome','allowed','admitted_at',t);
end $$;
revoke all on function private.reserve_email_capacity_internal(text,text,text,uuid,uuid,text) from public,anon,authenticated,pitchside_api;

create function private.reserve_notification_email_capacity(did uuid, token uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare d private.deliveries%rowtype; source_scope jsonb; lane text; result jsonb;
begin
 select * into d from private.deliveries where id=did for update;
 if not found or d.claim_token is distinct from token or token is null
 or d.channel<>'email' or d.status<>'sending' or d.lease_expires_at<=clock_timestamp()
 or d.smtp_started_at is not null or d.email_provider is distinct from 'ses' then
  return jsonb_build_object('outcome','invalid');
 end if;
 begin source_scope:=d.email_provider_scope::jsonb;
 exception when invalid_text_representation then return jsonb_build_object('outcome','invalid'); end;
 if jsonb_typeof(source_scope) is distinct from 'array' or jsonb_array_length(source_scope)<>4
 or source_scope->>0 !~ '^[a-z]{2}-[a-z]+-[0-9]$' or source_scope->>1 !~ '^[0-9]{12}$'
 or source_scope->>2 !~ '^[A-Za-z0-9_-]{1,64}$' or source_scope->>3 is distinct from 'pitchsidephysio.ie' then
  return jsonb_build_object('outcome','invalid');
 end if;
 select private.notification_work_class(o.event_type) into lane
 from private.outbox o where o.id=coalesce(d.invitation_event_id,(select event_id from public.notifications where id=d.notification_id));
 if lane is null then return jsonb_build_object('outcome','invalid'); end if;
 result:=private.reserve_email_capacity_internal(source_scope->>1,source_scope->>0,'notification',did,token,lane);
 -- A caller holding the delivery must still own a live lease after waiting for
 -- quota contention. Raising rolls back any newly inserted charge.
 if d.lease_expires_at<=clock_timestamp() then raise exception 'Email capacity claim expired' using errcode='40001'; end if;
 return result;
end $$;
revoke all on function private.reserve_notification_email_capacity(uuid,uuid) from public,anon,authenticated;
grant execute on function private.reserve_notification_email_capacity(uuid,uuid) to pitchside_api;
