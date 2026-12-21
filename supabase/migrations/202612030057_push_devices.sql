alter table private.device_tokens
 add column installation_id uuid unique,
 add column installation_hash text check(installation_hash ~ '^[a-f0-9]{64}$'),
 add column session_id uuid,
 add column permission text not null default 'unknown' check(permission in('unknown','granted','denied')),
 add column revision integer not null default 1 check(revision>0),
 add column updated_at timestamptz not null default clock_timestamp(),
 add column expires_at timestamptz not null default clock_timestamp();
-- Legacy registrations have no installation proof or session; never dispatch them.
update private.device_tokens set enabled=false;
alter table private.device_tokens add constraint device_binding check (
 (installation_id is null and installation_hash is null and session_id is null and enabled=false)
 or (installation_id is not null and installation_hash is not null and
 (not enabled or (session_id is not null and permission='granted')))
);
create index push_device_owner on private.device_tokens(user_id,updated_at desc,id);
create index push_device_session on private.device_tokens(session_id) where enabled;
create function private.guard_device_identity() returns trigger language plpgsql set search_path='' as $$
begin
 if (new.id,new.installation_id,new.installation_hash,new.platform,new.created_at)
 is distinct from (old.id,old.installation_id,old.installation_hash,old.platform,old.created_at)
 then raise exception 'Device installation identity cannot change';end if;return new;
end $$;
create trigger device_identity_immutable before update on private.device_tokens for each row execute function private.guard_device_identity();
create function private.lock_device_session(sid uuid,uid uuid) returns boolean
language plpgsql security definer set search_path='' as $$
begin
 perform s.id from auth.sessions s join auth.users u on u.id=s.user_id
 where s.id=sid and s.user_id=uid and (s.not_after is null or s.not_after>clock_timestamp()) and u.email_confirmed_at is not null
 for share of s;
 return found;
end $$;
create function private.revoke_session_devices() returns trigger language plpgsql security definer set search_path='' as $$
begin
 update private.device_tokens set enabled=false,session_id=null,revision=revision+1,updated_at=clock_timestamp()
 where session_id=old.id;
 return old;
end $$;
create trigger revoke_devices_after_session_delete after delete on auth.sessions for each row execute function private.revoke_session_devices();
revoke all on function private.lock_device_session(uuid,uuid),private.revoke_session_devices(),private.guard_device_identity() from public,anon,authenticated;
grant execute on function private.lock_device_session(uuid,uuid) to pitchside_api;
