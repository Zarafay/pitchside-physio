create index password_risk_retirement on private.password_risk_state(updated_at,user_id);
create function private.prune_password_risk() returns integer
language plpgsql security definer set search_path='' as $$
declare removed integer; retention_seconds integer;
begin
 select greatest(window_seconds,cooldown_seconds) into strict retention_seconds from private.password_risk_policy where singleton;
 with expired as (
  select user_id from private.password_risk_state
  where updated_at+make_interval(secs=>retention_seconds)<=clock_timestamp()
  order by updated_at,user_id limit 1000 for update skip locked
 ), deleted as (
  delete from private.password_risk_state s using expired e where s.user_id=e.user_id returning s.user_id
 ) select count(*)::integer into removed from deleted;
 return removed;
end;
$$;
revoke all on function private.prune_password_risk() from public,anon,authenticated,supabase_auth_admin;
grant execute on function private.prune_password_risk() to pitchside_api;
