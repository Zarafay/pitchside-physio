-- Direct Data API reads must follow the same logout/suspension boundary as
-- the application API. This helper exposes only the caller's active boolean.
create function public.has_active_session() returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from auth.sessions s join public.profiles p on p.id=s.user_id
    where s.id=nullif(auth.jwt()->>'session_id','')::uuid
      and s.user_id=auth.uid()
      and (s.not_after is null or s.not_after>now())
      and p.verification_status<>'suspended'
  );
$$;
revoke all on function public.has_active_session() from public,anon;
grant execute on function public.has_active_session() to authenticated;
alter policy own_profile on public.profiles using(id=auth.uid() and (select public.has_active_session()));
alter policy own_notifications on public.notifications using(user_id=auth.uid() and (select public.has_active_session()));
