create table private.site_content (
 id boolean primary key default true check(id),
 revision integer not null default 0,
 draft jsonb not null default '{}', published jsonb not null default '{}',
 published_at timestamptz, updated_at timestamptz not null default now()
);
insert into private.site_content(id) values(true);
create table private.site_content_history (
 id uuid primary key default gen_random_uuid(), revision integer not null unique,
 content jsonb not null, actor_id uuid references public.profiles on delete set null,
 created_at timestamptz not null default now()
);
create table private.moderation_flags (
 id uuid primary key default gen_random_uuid(),
 user_id uuid references public.profiles on delete cascade,
 job_id uuid references public.jobs on delete cascade,
 severity text not null check(severity in ('low','medium','high')),
 reason text not null check(length(reason) between 10 and 2000),
 state text not null default 'open' check(state in ('open','resolved')),
 resolution text, actor_id uuid references public.profiles on delete set null,
 created_at timestamptz not null default now(), resolved_at timestamptz,
 check(num_nonnulls(user_id,job_id)=1)
);
create index moderation_flags_queue on private.moderation_flags(state,created_at desc);
create table private.marketplace_badges (
 id uuid primary key default gen_random_uuid(), name text not null unique,
 description text not null, audience text not null check(audience in ('practitioner','organiser','all')),
 active boolean not null default true,
 created_at timestamptz not null default now()
);
create table private.badge_awards (
 id uuid primary key default gen_random_uuid(), badge_id uuid not null references private.marketplace_badges on delete cascade,
 user_id uuid not null references public.profiles on delete cascade,
 reason text not null, actor_id uuid references public.profiles on delete set null,
 revoked_at timestamptz, created_at timestamptz not null default now()
);
create unique index active_badge_award on private.badge_awards(badge_id,user_id) where revoked_at is null;
revoke all on private.site_content,private.site_content_history,private.moderation_flags,private.marketplace_badges,private.badge_awards from public,anon,authenticated,service_role,supabase_auth_admin;
grant select,insert,update on private.site_content,private.moderation_flags,private.marketplace_badges,private.badge_awards to pitchside_api;
grant select,insert on private.site_content_history to pitchside_api;
