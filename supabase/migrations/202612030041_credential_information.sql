alter table public.credentials drop constraint credentials_status_check;
alter table public.credentials add constraint credentials_status_check
 check(status in ('pending','needs_information','approved','rejected','expired'));
alter table public.credentials add column review_version integer not null default 1;
create function private.credential_review_version() returns trigger language plpgsql set search_path='' as $$
begin
 if (new.status,new.review_note,new.reviewed_at,new.storage_path,new.expires_at)
   is distinct from (old.status,old.review_note,old.reviewed_at,old.storage_path,old.expires_at) then
   new.review_version := old.review_version+1;
 else new.review_version := old.review_version;
 end if;
 return new;
end $$;
create trigger credential_review_version before update on public.credentials
 for each row execute function private.credential_review_version();

create table private.credential_information (
 id uuid primary key default gen_random_uuid(),
 credential_id uuid not null references public.credentials on delete cascade,
 user_id uuid not null references public.profiles,
 requested_by uuid not null references public.profiles,
 question text not null check(length(question) between 10 and 2000),
 requested_version integer not null,
 created_at timestamptz not null default now(),
 response text check(length(response) between 10 and 4000),
 replacement_id uuid references public.credentials on delete set null,
 responded_at timestamptz,
 closed_at timestamptz,
 outcome text check(outcome in ('approved','rejected','follow_up')),
 check((response is null)=(responded_at is null)),
 check((closed_at is null)=(outcome is null))
);
create unique index credential_information_open on private.credential_information(credential_id) where closed_at is null;
create index credential_information_history on private.credential_information(credential_id,created_at desc,id desc);
revoke all on private.credential_information from public,anon,authenticated;
grant select,insert,update on private.credential_information to pitchside_api;
create trigger live_credential_information before insert or update on private.credential_information
 for each row execute function private.guard_live_account_write('user_id');
