create table private.marketplace_settings (
 id boolean primary key default true check(id),revision integer not null default 0,
 draft jsonb not null check(jsonb_typeof(draft)='object'),updated_at timestamptz not null default now()
);
insert into private.marketplace_settings(id,draft) values(true,'{"fixturePlatformFeeMinor":1500,"advertPriceMinor":4900,"advertDurationDays":30,"reservationMinutes":15}');
create table private.marketplace_setting_versions (
 revision integer primary key,values jsonb not null check(jsonb_typeof(values)='object'),
 effective_at timestamptz not null,created_at timestamptz not null default now(),
 actor_id uuid references public.profiles on delete set null,cancelled_at timestamptz
);
insert into private.marketplace_setting_versions(revision,values,effective_at) select 0,draft,now() from private.marketplace_settings;
revoke all on private.marketplace_settings,private.marketplace_setting_versions from public,anon,authenticated,service_role,supabase_auth_admin;
grant select,update on private.marketplace_settings to pitchside_api;
grant select,insert on private.marketplace_setting_versions to pitchside_api;
grant update(cancelled_at) on private.marketplace_setting_versions to pitchside_api;
