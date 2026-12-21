create extension if not exists pgcrypto;
create extension if not exists btree_gist;
create schema if not exists private;
create table if not exists public.profiles (
 id uuid primary key references auth.users(id) on delete cascade,
 full_name text not null, email text not null, profession text not null default 'Club organiser',
 is_practitioner boolean not null default false, is_admin boolean not null default false,
 verification_status text not null default 'pending' check (verification_status in ('pending','needs_information','verified','restricted','suspended')),
 county text not null default 'Dublin', bio text not null default '', experience_years integer not null default 0 check(experience_years>=0),
 sports text[] not null default array['Gaelic football','Hurling','Rugby','Soccer','Camogie'],
 preferred_counties text[] not null default '{}', minimum_fee integer not null default 0,
 notifications jsonb not null default '{"discovery":true,"messages":true,"email":true,"push":true}',
 created_at timestamptz not null default now()
);
create table public.organisations (id uuid primary key default gen_random_uuid(),name text not null,county text not null,created_at timestamptz not null default now());
create table public.memberships (organisation_id uuid references public.organisations on delete cascade,user_id uuid references public.profiles on delete cascade,role text not null check(role in ('owner','manager','finance')),primary key(organisation_id,user_id));
create table public.jobs (
 id uuid primary key default gen_random_uuid(),owner_id uuid not null references public.profiles,organisation_id uuid references public.organisations,
 title text not null,sport text not null,county text not null,venue text not null,
 starts_at timestamptz not null,ends_at timestamptz not null,arrival_at timestamptz not null,
 cover_type text not null default 'fixture' check(cover_type in ('fixture','seasonal','yearly')),
 status text not null default 'open' check(status in ('draft','awaiting_payment','open','reserved','filled','closed','expired')),
 profession text not null default 'Physiotherapist',description text not null default '',duties text[] not null default '{}',equipment text not null default 'Practitioner brings equipment',
 budget integer check(budget>=0),payment_basis text not null default 'Per fixture',commitment text not null default '',application_deadline timestamptz,
 payer_id uuid not null references public.profiles,contact_name text not null default '',contact_phone text not null default '',
 version integer not null default 1,created_at timestamptz not null default now(),check(ends_at>starts_at),check(arrival_at<=starts_at)
);
create table public.quotes (
 id uuid primary key default gen_random_uuid(),job_id uuid not null references public.jobs,practitioner_id uuid not null references public.profiles,
 amount integer not null check(amount>0 and amount<=10000000),anonymous_label text not null,message text not null default '',
 status text not null default 'pending' check(status in ('pending','selected','accepted','unsuccessful','withdrawn','stale')),
 version integer not null default 1,job_version integer not null,created_at timestamptz not null default now(),unique(job_id,practitioner_id)
);
create table public.bookings (
 id uuid primary key default gen_random_uuid(),job_id uuid not null references public.jobs,quote_id uuid not null references public.quotes,
 requester_id uuid not null references public.profiles,practitioner_id uuid not null references public.profiles,payer_id uuid not null references public.profiles,
 status text not null default 'awaiting_payment' check(status in ('awaiting_payment','confirmed','awaiting_completion','completed','cancelled','disputed')),
 payment_status text not null default 'pending' check(payment_status in ('pending','processing','paid','failed','refunded','partially_refunded')),
 payout_status text not null default 'not_eligible' check(payout_status in ('not_eligible','pending','released','paid','failed','paused')),
 fee integer not null check(fee>0),platform_fee integer not null default 1500,currency text not null default 'EUR',
 starts_at timestamptz not null,ends_at timestamptz not null,reserved_until timestamptz,
 policy_version text not null default 'draft-v2',schedule_version integer not null default 1,
 created_at timestamptz not null default now()
);
create unique index booking_active_job on public.bookings(job_id) where status in ('awaiting_payment','confirmed','awaiting_completion','completed','disputed');
alter table public.bookings add constraint practitioner_no_overlap exclude using gist (practitioner_id with =,tstzrange(starts_at,ends_at,'[)') with &&) where (status in ('awaiting_payment','confirmed','awaiting_completion','completed','disputed'));
create table public.payments (id uuid primary key default gen_random_uuid(),booking_id uuid references public.bookings,job_id uuid references public.jobs,payer_id uuid not null references public.profiles,kind text not null check(kind in ('fixture','advert','refund','payout')),amount integer not null check(amount>=0),status text not null,provider text not null default 'local_simulator',idempotency_key text unique not null,created_at timestamptz not null default now());
create table public.credentials (id uuid primary key default gen_random_uuid(),user_id uuid not null references public.profiles,kind text not null,label text not null,expires_at date,status text not null default 'pending' check(status in ('pending','approved','rejected','expired')),review_note text not null default '',reviewed_by uuid references public.profiles,reviewed_at timestamptz,storage_path text,created_at timestamptz not null default now());
create table public.applications (id uuid primary key default gen_random_uuid(),job_id uuid not null references public.jobs,practitioner_id uuid not null references public.profiles,rates text not null,availability text not null,message text not null default '',status text not null default 'submitted' check(status in ('submitted','shortlisted','unsuccessful','withdrawn')),consent_at timestamptz not null default now(),created_at timestamptz not null default now(),unique(job_id,practitioner_id));
create table public.saved_jobs(user_id uuid references public.profiles on delete cascade,job_id uuid references public.jobs on delete cascade,primary key(user_id,job_id));
create table public.conversations(id uuid primary key default gen_random_uuid(),job_id uuid references public.jobs,booking_id uuid references public.bookings,kind text not null check(kind in ('fixture','booking','role','support')),created_at timestamptz not null default now());
create table public.conversation_members(conversation_id uuid references public.conversations on delete cascade,user_id uuid references public.profiles,last_read_at timestamptz,primary key(conversation_id,user_id));
create table public.messages(id uuid primary key default gen_random_uuid(),conversation_id uuid not null references public.conversations,author_id uuid not null references public.profiles,client_message_id uuid not null,body text not null check(length(body)<=4000),status text not null default 'released' check(status in ('pending','released','rejected')),created_at timestamptz not null default now(),released_at timestamptz,unique(author_id,client_message_id));
create table public.cases(id uuid primary key default gen_random_uuid(),booking_id uuid references public.bookings,reporter_id uuid not null references public.profiles,category text not null,description text not null,status text not null default 'open' check(status in ('open','reviewing','resolved')),resolution text,created_at timestamptz not null default now());
create table public.reschedule_requests(id uuid primary key default gen_random_uuid(),booking_id uuid not null references public.bookings,proposer_id uuid not null references public.profiles,starts_at timestamptz not null,ends_at timestamptz not null,status text not null default 'pending',created_at timestamptz not null default now(),check(ends_at>starts_at));
create table public.reviews(id uuid primary key default gen_random_uuid(),booking_id uuid not null unique references public.bookings,author_id uuid not null references public.profiles,practitioner_id uuid not null references public.profiles,rating integer not null check(rating between 1 and 5),body text not null,status text not null default 'pending',created_at timestamptz not null default now());
create table private.outbox(id uuid primary key default gen_random_uuid(),event_type text not null,resource_type text not null,resource_id uuid,actor_id uuid,recipient_ids uuid[] not null,metadata jsonb not null default '{}',created_at timestamptz not null default now(),processed_at timestamptz,attempts integer not null default 0,error text);
create table public.notifications(id uuid primary key default gen_random_uuid(),event_id uuid not null references private.outbox,user_id uuid not null references public.profiles,title text not null,body text not null,href text not null,category text not null,read_at timestamptz,created_at timestamptz not null default now(),unique(event_id,user_id));
create table private.deliveries(id uuid primary key default gen_random_uuid(),notification_id uuid not null references public.notifications,user_id uuid not null references public.profiles,channel text not null check(channel in ('email','push')),status text not null default 'queued' check(status in ('queued','sending','accepted','suppressed','failed','ambiguous','unsupported')),attempts integer not null default 0,next_attempt_at timestamptz not null default now(),provider_id text,error text,created_at timestamptz not null default now(),unique(notification_id,channel));
create table private.audit(id uuid primary key default gen_random_uuid(),actor_id uuid,event text not null,resource_id uuid,detail jsonb not null default '{}',created_at timestamptz not null default now());
create table private.schedule_receipts(key text primary key,created_at timestamptz not null default now());
create index jobs_search on public.jobs(status,county,sport,starts_at);
create index quotes_job on public.quotes(job_id);
create index notifications_owner on public.notifications(user_id,created_at desc);
create index outbox_unprocessed on private.outbox(created_at) where processed_at is null;
create index deliveries_queued on private.deliveries(next_attempt_at) where status='queued';
create index messages_thread on public.messages(conversation_id,created_at);
-- The versioned API owns domain access. No privileged domain table is directly exposed.
do $$ declare t record; begin for t in select tablename from pg_tables where schemaname='public' loop execute format('alter table public.%I enable row level security',t.tablename);execute format('revoke all on public.%I from anon, authenticated',t.tablename); end loop; end $$;
revoke all on schema private from public,anon,authenticated;
grant usage on schema public to authenticated;
grant select on public.notifications to authenticated;
create policy own_notifications on public.notifications for select to authenticated using(user_id=auth.uid());
grant select on public.profiles to authenticated;
create policy own_profile on public.profiles for select to authenticated using(id=auth.uid());
-- No role (including authenticated) may self-assign admin/verification via the Data API.
