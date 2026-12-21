alter table public.conversation_members add column email_muted boolean not null default false;
create table public.availability_blocks(id uuid primary key default gen_random_uuid(),user_id uuid not null references public.profiles,starts_at timestamptz not null,ends_at timestamptz not null,label text not null default 'Unavailable',check(ends_at>starts_at));
alter table public.availability_blocks enable row level security;
revoke all on public.availability_blocks from anon,authenticated;
create index availability_user on public.availability_blocks(user_id,starts_at,ends_at);
create table private.email_suppressions(email text primary key,reason text not null,created_at timestamptz not null default now());
create table private.device_tokens(id uuid primary key default gen_random_uuid(),user_id uuid not null references public.profiles,platform text not null check(platform in ('ios','android')),token text unique not null,enabled boolean not null default true,created_at timestamptz not null default now());
