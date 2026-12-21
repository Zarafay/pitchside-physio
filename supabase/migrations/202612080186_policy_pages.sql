create table private.policy_pages (
 slug text primary key check(slug in ('platform','terms','privacy','cancellation')),
 revision integer not null default 0 check(revision>=0),
 draft jsonb not null check(jsonb_typeof(draft)='object'),
 published jsonb check(published is null or jsonb_typeof(published)='object'),
 published_revision integer,published_at timestamptz,updated_at timestamptz not null default now()
);
create table private.policy_page_history (
 id uuid primary key default gen_random_uuid(),slug text not null references private.policy_pages,
 revision integer not null,action text not null check(action in ('draft','publish','restore')),
 document jsonb not null check(jsonb_typeof(document)='object'),
 reason text not null,actor_id uuid references public.profiles on delete set null,
 created_at timestamptz not null default now(),unique(slug,revision)
);
revoke all on private.policy_pages,private.policy_page_history from public,anon,authenticated,service_role,supabase_auth_admin;
grant select,insert,update on private.policy_pages to pitchside_api;
grant select,insert on private.policy_page_history to pitchside_api;
