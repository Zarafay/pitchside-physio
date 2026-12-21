-- A committed receipt makes retrying a bulk request safe after a network loss.
create table private.admin_bulk_actions (
 actor_id uuid not null references public.profiles on delete cascade,
 id uuid not null,
 request_hash text not null check(length(request_hash)=64),
 result jsonb,
 created_at timestamptz not null default now(),
 primary key(actor_id,id)
);
revoke all on private.admin_bulk_actions from public,anon,authenticated,service_role,supabase_auth_admin;
grant select,insert,update on private.admin_bulk_actions to pitchside_api;
