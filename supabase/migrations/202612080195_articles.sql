create table private.articles (
 id uuid primary key,
 slug text not null unique check(slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length(slug) between 3 and 100),
 revision integer not null default 0 check(revision>=0),
 draft jsonb not null check(jsonb_typeof(draft)='object'),
 published jsonb check(published is null or jsonb_typeof(published)='object'),
 published_revision integer,published_at timestamptz,
 created_at timestamptz not null default now(),updated_at timestamptz not null default now()
);
create table private.article_history (
 id uuid primary key default gen_random_uuid(),article_id uuid not null references private.articles,
 revision integer not null,action text not null check(action in ('draft','publish','unpublish','restore')),
 document jsonb not null check(jsonb_typeof(document)='object'),
 reason text not null check(length(reason) between 10 and 2000),
 actor_id uuid references public.profiles on delete set null,
 created_at timestamptz not null default now(),unique(article_id,revision)
);
create index articles_published on private.articles(published_at desc,id) where published is not null;
revoke all on private.articles,private.article_history from public,anon,authenticated,service_role,supabase_auth_admin;
grant select,insert,update on private.articles to pitchside_api;
grant select,insert on private.article_history to pitchside_api;
