-- Runtime is not a database owner, superuser or generic RLS bypass role.
create role pitchside_api nologin nosuperuser nocreatedb nocreaterole
  noreplication nobypassrls noinherit;
grant usage on schema public,private to pitchside_api;
grant select on private.runtime_identity,private.email_suppressions to pitchside_api;
grant select,insert on private.audit,private.schedule_receipts to pitchside_api;
grant select,insert,update on private.outbox,private.deliveries,
  private.device_tokens,private.payment_attempts,private.provider_events,
  private.provider_refunds to pitchside_api;
grant select,insert,update,delete on private.rate_limit_buckets to pitchside_api;

grant select,update on public.profiles to pitchside_api;
grant select,insert on public.organisations,public.conversations,public.payments to pitchside_api;
grant select,insert,delete on public.saved_jobs,public.availability_blocks to pitchside_api;
grant select,insert,update,delete on public.memberships to pitchside_api;
grant select,insert,update on public.jobs,public.quotes,public.bookings,
  public.credentials,public.applications,public.conversation_members,public.messages,
  public.cases,public.reschedule_requests,public.reviews,public.notifications,
  public.organisation_invites to pitchside_api;

do $$ declare t text; begin
  foreach t in array array['profiles','organisations','memberships','jobs','quotes',
    'bookings','payments','credentials','applications','saved_jobs','conversations',
    'conversation_members','messages','cases','reschedule_requests','reviews',
    'notifications','availability_blocks','organisation_invites'] loop
    execute format('create policy runtime_access on public.%I to pitchside_api using(true) with check(true)',t);
  end loop;
end $$;

-- Narrow projections avoid exposing Auth hashes, refresh tokens or factor keys
-- to the runtime role. The API still validates signed tokens and ownership.
create function private.active_auth_session(sid uuid,uid uuid)
returns table(aal text,factor_status text)
language sql stable security definer set search_path='' as $$
  select s.aal::text,f.status::text from auth.sessions s
    join auth.users u on u.id=s.user_id
    left join auth.mfa_factors f on f.id=s.factor_id and f.user_id=s.user_id
  where s.id=sid and s.user_id=uid and (s.not_after is null or s.not_after>now())
    and u.email_confirmed_at is not null;
$$;
create function private.account_mfa_factors(uid uuid)
returns table(id uuid,friendly_name text,factor_type text,status text,created_at timestamptz)
language sql stable security definer set search_path='' as $$
  select f.id,f.friendly_name,f.factor_type::text,f.status::text,f.created_at
    from auth.mfa_factors f where f.user_id=uid;
$$;
revoke all on function private.active_auth_session(uuid,uuid),private.account_mfa_factors(uuid)
  from public,anon,authenticated;
grant execute on function private.active_auth_session(uuid,uuid),private.account_mfa_factors(uuid)
  to pitchside_api;
