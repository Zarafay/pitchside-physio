-- A bounded Auth-owned signal, not a device fingerprint or compromise verdict.
create table private.password_risk_policy (
 singleton boolean primary key default true check(singleton),
 failed_checks integer not null check(failed_checks between 3 and 100),
 window_seconds integer not null check(window_seconds between 60 and 86400),
 cooldown_seconds integer not null check(cooldown_seconds between 3600 and 604800),
 version text not null check(length(version) between 1 and 100),
 approved_for_launch boolean not null default false
);
insert into private.password_risk_policy values(true,5,900,86400,'draft-password-risk-v1',false);
create table private.password_risk_state (
 user_id uuid primary key references public.profiles(id) on delete cascade,
 window_started_at timestamptz not null,
 failed_checks integer not null default 0 check(failed_checks between 0 and 1000),
 last_alert_at timestamptz,
 updated_at timestamptz not null default clock_timestamp()
);
alter table private.password_risk_policy enable row level security;
alter table private.password_risk_state enable row level security;
revoke all on private.password_risk_policy,private.password_risk_state from public,anon,authenticated,pitchside_api,supabase_auth_admin;

create function private.password_risk_hook(event jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare uid uuid; valid boolean; state private.password_risk_state; policy private.password_risk_policy; observed timestamptz;
begin
 if jsonb_typeof(event->'valid') is distinct from 'boolean' or jsonb_typeof(event->'user_id') is distinct from 'string' then
   raise exception 'Invalid password verification observation' using errcode='22023';
 end if;
 uid:=(event->>'user_id')::uuid; valid:=(event->>'valid')::boolean;
 -- Holding the profile lock makes account closure and state cleanup serialize.
 perform 1 from public.profiles p join auth.users u on u.id=p.id
 where p.id=uid and p.account_state='active' and p.verification_status<>'suspended'
 and u.email_confirmed_at is not null for share of p;
 if not found then return '{"decision":"continue"}'::jsonb; end if;
 perform pg_advisory_xact_lock(hashtextextended('password-risk:'||uid::text,0));
 select * into strict policy from private.password_risk_policy where singleton;
 observed:=clock_timestamp();
 -- Ordinary valid checks do not allocate persistent signal state.
 if not valid then
  insert into private.password_risk_state(user_id,window_started_at) values(uid,observed) on conflict do nothing;
 end if;
 select * into state from private.password_risk_state where user_id=uid for update;
 if not found then return '{"decision":"continue"}'::jsonb; end if;
 if state.window_started_at+make_interval(secs=>policy.window_seconds)<=observed then
  state.window_started_at:=observed; state.failed_checks:=0;
 end if;
 if not valid then
  update private.password_risk_state set failed_checks=least(state.failed_checks+1,1000),window_started_at=state.window_started_at,updated_at=observed where user_id=uid;
 else
  if state.failed_checks>=policy.failed_checks and (state.last_alert_at is null or state.last_alert_at+make_interval(secs=>policy.cooldown_seconds)<=observed) then
   insert into private.outbox(event_type,resource_type,resource_id,actor_id,recipient_ids,metadata)
   values('auth.suspicious_session','profile',uid,null,array[uid],jsonb_build_object('reason','valid_password_after_failed_checks','failed_checks',state.failed_checks,'window_seconds',policy.window_seconds,'policy_version',policy.version));
   insert into private.audit(actor_id,event,resource_id,detail)
   values(null,'auth.suspicious_session',uid,jsonb_build_object('reason','valid_password_after_failed_checks','failed_checks',state.failed_checks,'policy_version',policy.version));
   state.last_alert_at:=observed;
  end if;
  -- Success resets the sequence even during cooldown. No account lockout.
  update private.password_risk_state set failed_checks=0,window_started_at=observed,last_alert_at=state.last_alert_at,updated_at=observed where user_id=uid;
 end if;
 return '{"decision":"continue"}'::jsonb;
end;
$$;
revoke all on function private.password_risk_hook(jsonb) from public,anon,authenticated,pitchside_api;
grant usage on schema private to supabase_auth_admin;
grant execute on function private.password_risk_hook(jsonb) to supabase_auth_admin;

create function private.clear_closed_password_risk() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if new.account_state<>'active' then delete from private.password_risk_state where user_id=new.id; end if;
 return new;
end;
$$;
revoke all on function private.clear_closed_password_risk() from public,anon,authenticated,pitchside_api,supabase_auth_admin;
create trigger clear_closed_password_risk after update of account_state on public.profiles
 for each row when(old.account_state is distinct from new.account_state) execute function private.clear_closed_password_risk();
