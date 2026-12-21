-- Small sanitised local previews. Neither originals nor public storage URLs
-- are retained. Production object storage remains a separate release gate.
create table private.profile_photos (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  revision uuid not null default gen_random_uuid(),
  content bytea not null check(octet_length(content) between 1 and 262144),
  content_hash text not null check(content_hash ~ '^[a-f0-9]{64}$'),
  scanner_engine text not null,
  updated_at timestamptz not null default now()
);
revoke all on private.profile_photos from public,anon,authenticated;
grant select,insert,update,delete on private.profile_photos to pitchside_api;
