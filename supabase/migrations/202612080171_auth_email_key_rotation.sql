-- Owner-only local key rotation receipts. Private keys never enter PostgreSQL.
create table private.auth_email_key_rotations (
 new_key_id uuid primary key references private.auth_email_keys(id),
 previous_key_id uuid not null references private.auth_email_keys(id),
 created_at timestamptz not null default clock_timestamp(),
 check(new_key_id<>previous_key_id)
);
revoke all on private.auth_email_key_rotations from public,anon,authenticated,pitchside_api,supabase_auth_admin;
create function private.guard_auth_email_key_rotation() returns trigger
language plpgsql set search_path='' as $$
begin raise exception 'Auth email key rotation receipts cannot be rewritten'; end $$;
revoke all on function private.guard_auth_email_key_rotation() from public,anon,authenticated,pitchside_api,supabase_auth_admin;
create trigger auth_email_key_rotation_immutable before update on private.auth_email_key_rotations
for each row execute function private.guard_auth_email_key_rotation();
comment on table private.auth_email_key_rotations is 'Owner-only planned key activation receipts; key material remains in the local private directory. No deletion/retirement authorization is implied.';
