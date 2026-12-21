-- Staging only, after the numbered migrations. The offline preparation tool
-- replaces the UUID and public key. This file contains no private key.
begin;
do $$ begin
  if not exists(select 1 from private.runtime_identity
    where project_key='pitchside-physio-staging-__PROJECT_REF__' and singleton)
    then raise exception 'Unexpected staging database identity'; end if;
end $$;
create table private.staging_photo_assets(
  revision uuid primary key,
  cloud_name text not null check(cloud_name ~ '^[a-z0-9_-]+$'),
  confirmed boolean not null default false,
  created_at timestamptz not null default clock_timestamp()
);
revoke all on private.staging_photo_assets from public,anon,authenticated;
grant select,insert,update,delete on private.staging_photo_assets to pitchside_api;
create unique index profile_photo_revision on private.profile_photos(revision);
insert into private.auth_email_keys(id,public_key)
values('__KEY_ID__',extensions.dearmor($key$__PUBLIC_KEY__$key$));
-- The default scope is inert on staging. Only explicit SMTP routes can send.
insert into private.auth_email_settings(singleton,enabled,key_id,provider,provider_scope)
values(true,true,'__KEY_ID__','mailpit','local-auth-v1');
commit;
