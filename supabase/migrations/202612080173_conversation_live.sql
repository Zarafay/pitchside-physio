-- Short-lived capabilities and cross-process connection admission. No content,
-- bearer JWT, refresh token or raw network address is stored here.
create table private.conversation_live_tickets (
 token_hash text primary key check(token_hash ~ '^[a-f0-9]{64}$'),
 user_id uuid not null references public.profiles(id) on delete cascade,
 session_id uuid not null,
 conversation_id uuid not null references public.conversations(id) on delete cascade,
 origin text not null check(length(origin) between 1 and 256),
 mfa_verified boolean not null,
 credential_expires timestamptz not null,
 created_at timestamptz not null default clock_timestamp(),
 expires_at timestamptz not null,
 check(expires_at>created_at and expires_at<=created_at+interval '15 seconds' and expires_at<=credential_expires)
);
create index conversation_live_ticket_owner on private.conversation_live_tickets(user_id,expires_at);
create index conversation_live_ticket_expiry on private.conversation_live_tickets(expires_at);
create table private.conversation_live_connections (
 id uuid primary key,
 ip_key text not null check(ip_key ~ '^[a-f0-9]{64}$'),
 origin text not null check(length(origin) between 1 and 256),
 user_id uuid references public.profiles(id) on delete cascade,
 session_id uuid,
 conversation_id uuid references public.conversations(id) on delete cascade,
 mfa_verified boolean not null default false,
 credential_expires timestamptz,
 created_at timestamptz not null default clock_timestamp(),
 absolute_expires timestamptz not null,
 expires_at timestamptz not null,
 closed_at timestamptz,
 check(num_nonnulls(user_id,session_id,conversation_id,credential_expires) in(0,4)),
 check(user_id is not null or not mfa_verified),
 check(absolute_expires>created_at and absolute_expires<=created_at+interval '10 minutes'),
 check(expires_at<=absolute_expires and (credential_expires is null or expires_at<=credential_expires))
);
create index conversation_live_ip on private.conversation_live_connections(ip_key,expires_at) where closed_at is null;
create index conversation_live_user on private.conversation_live_connections(user_id,expires_at) where closed_at is null;
create index conversation_live_expiry on private.conversation_live_connections(expires_at);
revoke all on private.conversation_live_tickets,private.conversation_live_connections from public,anon,authenticated,service_role,supabase_auth_admin,pitchside_api;
grant select,insert,delete on private.conversation_live_tickets to pitchside_api;
grant select,insert,update,delete on private.conversation_live_connections to pitchside_api;

create function private.guard_conversation_live_connection() returns trigger
language plpgsql set search_path='' as $$
begin
 if (new.id,new.ip_key,new.origin,new.created_at,new.absolute_expires) is distinct from
    (old.id,old.ip_key,old.origin,old.created_at,old.absolute_expires)
 or (old.user_id is not null and
    (new.user_id,new.session_id,new.conversation_id,new.mfa_verified,new.credential_expires) is distinct from
    (old.user_id,old.session_id,old.conversation_id,old.mfa_verified,old.credential_expires))
 or (old.closed_at is not null and new is distinct from old) then
   raise exception 'Live connection identity is immutable' using errcode='23514';
 end if;
 return new;
end $$;
revoke all on function private.guard_conversation_live_connection() from public,anon,authenticated,service_role,supabase_auth_admin,pitchside_api;
create trigger conversation_live_identity before update on private.conversation_live_connections
 for each row execute function private.guard_conversation_live_connection();

-- Called after conversation/organisation/profile locks. Keep the Auth rows
-- locked through server enqueue, so a concurrent deletion/downgrade cannot
-- commit before a frame authorized by the previous session is queued.
create function private.lock_conversation_live_session(sid uuid,uid uuid,require_mfa boolean) returns boolean
language plpgsql security definer set search_path='' as $$
declare session_aal text; factor uuid; until_at timestamptz; factor_state text;
begin
 perform 1 from auth.users where id=uid and email_confirmed_at is not null
 and(banned_until is null or banned_until<=clock_timestamp()) for share;
 if not found then return false; end if;
 select aal::text,factor_id,not_after into session_aal,factor,until_at
 from auth.sessions where id=sid and user_id=uid for share;
 if not found then return false; end if;
 if require_mfa then
   if session_aal is distinct from 'aal2' or factor is null then return false; end if;
   select status::text into factor_state from auth.mfa_factors where id=factor and user_id=uid for share;
   if factor_state is distinct from 'verified' then return false; end if;
 end if;
 return until_at is null or until_at>clock_timestamp();
end $$;
revoke all on function private.lock_conversation_live_session(uuid,uuid,boolean) from public,anon,authenticated,service_role,supabase_auth_admin;
grant execute on function private.lock_conversation_live_session(uuid,uuid,boolean) to pitchside_api;

create function private.notify_conversation_live() returns trigger
language plpgsql security definer set search_path='' as $$
declare cid uuid; recipient uuid;
begin
 if tg_table_name='messages' then
   if tg_op='DELETE' then cid:=old.conversation_id; recipient:=old.author_id;
     if old.status='released' then recipient:=null; end if;
   else cid:=new.conversation_id; recipient:=new.author_id;
     if new.status='released' then recipient:=null;
     elsif tg_op='UPDATE' and old.status='released' then recipient:=null; end if;
   end if;
 elsif tg_table_name='message_reads' then
   select conversation_id,author_id into cid,recipient from public.messages where id=new.message_id and status='released';
 else cid:=new.id;
 end if;
 if cid is not null then
   perform pg_notify('pitchside_conversation_live',json_build_object('thread',cid,'recipient',recipient)::text);
 end if;
 return null;
end $$;
revoke all on function private.notify_conversation_live() from public,anon,authenticated,service_role,supabase_auth_admin,pitchside_api;
create trigger conversation_live_message after insert or update or delete on public.messages for each row execute function private.notify_conversation_live();
create trigger conversation_live_state after update of state,lifecycle_version on public.conversations for each row execute function private.notify_conversation_live();
create trigger conversation_live_read after insert on private.message_reads for each row execute function private.notify_conversation_live();

create function private.notify_conversation_live_access() returns trigger
language plpgsql security definer set search_path='' as $$
declare uid uuid;
begin
 if tg_table_name in('profiles','users') then
   if tg_op='DELETE' then uid:=old.id; else uid:=new.id; end if;
 else
   if tg_op='DELETE' then uid:=old.user_id; else uid:=new.user_id; end if;
 end if;
 perform pg_notify('pitchside_conversation_live',json_build_object('access',uid)::text);
 return null;
end $$;
revoke all on function private.notify_conversation_live_access() from public,anon,authenticated,service_role,supabase_auth_admin,pitchside_api;
create trigger conversation_live_membership after insert or update or delete on public.memberships for each row execute function private.notify_conversation_live_access();
create trigger conversation_live_staff after insert or update or delete on private.staff_access for each row execute function private.notify_conversation_live_access();
create trigger conversation_live_profile after update of account_state,verification_status,is_admin on public.profiles for each row execute function private.notify_conversation_live_access();
create trigger conversation_live_session after delete or update of aal,factor_id,not_after on auth.sessions for each row execute function private.notify_conversation_live_access();
create trigger conversation_live_factor after delete or update of status on auth.mfa_factors for each row execute function private.notify_conversation_live_access();
create trigger conversation_live_auth_user after delete or update of email_confirmed_at,banned_until on auth.users for each row execute function private.notify_conversation_live_access();
