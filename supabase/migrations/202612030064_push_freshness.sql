-- Provisional policy, configurable by trusted operations for future intents only.
create table private.push_policy(
 singleton boolean primary key default true check(singleton),
 max_age_seconds integer not null default 300 check(max_age_seconds between 60 and 3600),
 version text not null default 'provisional-v1' check(length(version) between 1 and 80)
);
insert into private.push_policy default values;
revoke all on private.push_policy from public,anon,authenticated;
grant select on private.push_policy to pitchside_api;
alter table private.deliveries add column push_expires_at timestamptz;
alter table private.deliveries add column push_policy_version text;
update private.deliveries d set push_expires_at=least(d.created_at,n.created_at,o.created_at,clock_timestamp())+interval '300 seconds',push_policy_version='provisional-v1'
 from public.notifications n join private.outbox o on o.id=n.event_id where d.channel='push' and d.notification_id=n.id;
alter table private.deliveries add constraint push_freshness_binding check(
 (channel='push' and push_expires_at is not null and isfinite(push_expires_at) and push_policy_version is not null and length(push_policy_version) between 1 and 80)
 or (channel<>'push' and push_expires_at is null and push_policy_version is null)
);
create function private.guard_push_freshness() returns trigger language plpgsql set search_path='' as $$
declare origin timestamptz; seconds integer; policy text;
begin
 if TG_OP='UPDATE' then
  if (new.push_expires_at,new.push_policy_version) is distinct from (old.push_expires_at,old.push_policy_version)
   or ((new.channel='push' or old.channel='push') and new.channel is distinct from old.channel)
   then raise exception 'Push freshness binding is immutable';end if;
 elsif new.channel='push' then
  if new.push_expires_at is not null or new.push_policy_version is not null then raise exception 'Push deadline is server assigned';end if;
  select least(n.created_at,o.created_at,new.created_at,clock_timestamp()) into origin from public.notifications n join private.outbox o on o.id=n.event_id where n.id=new.notification_id and n.user_id=new.user_id;
  select p.max_age_seconds,p.version into seconds,policy from private.push_policy p where singleton;
  if origin is null or seconds is null then raise exception 'Push freshness context is missing';end if;
  new.push_expires_at:=origin+make_interval(secs=>seconds);new.push_policy_version:=policy;
 end if;return new;
end $$;
create trigger push_freshness_immutable before insert or update on private.deliveries for each row execute function private.guard_push_freshness();
revoke all on function private.guard_push_freshness() from public,anon,authenticated;
create index deliveries_push_unplanned on private.deliveries(push_expires_at,id) where channel='push' and status='unsupported';
alter table private.push_attempts drop constraint push_attempts_outcome_check;
alter table private.push_attempts add constraint push_attempts_outcome_check check(outcome in('accepted','retryable','permanent','ambiguous','invalid_token','expired'));
