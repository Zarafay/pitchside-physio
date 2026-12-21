create table private.content_media (
 id uuid primary key default gen_random_uuid(),
 label text not null check(length(label) between 1 and 120),
 content bytea not null check(octet_length(content) between 1 and 1572864),
 content_hash text not null check(content_hash ~ '^[a-f0-9]{64}$'),
 scanner_engine text not null,
 actor_id uuid references public.profiles on delete set null,
 created_at timestamptz not null default now()
);
revoke all on private.content_media from public,anon,authenticated,service_role,supabase_auth_admin;
grant select,insert on private.content_media to pitchside_api;
