-- Supporting files are private to their submitting
-- participant and current MFA administrators. Storage access stays server-only.
alter table private.case_evidence_requests add constraint case_evidence_id_case unique(id,case_id);
create table private.case_files (
 id uuid primary key default gen_random_uuid(),
 case_id uuid not null references public.cases on delete cascade,
 request_id uuid,
 owner_id uuid not null references public.profiles,
 upload_key uuid not null,
 label text not null check(length(label) between 3 and 120),
 storage_path text not null unique,
 sha256 text not null check(sha256 ~ '^[a-f0-9]{64}$'),
 size_bytes integer not null check(size_bytes between 1 and 10485760),
 mime text not null check(mime in('application/pdf','image/png','image/jpeg')),
 status text not null default 'uploading' check(status in('uploading','queued','scanning','clean','blocked','failed')),
 revision integer not null default 1 check(revision>0),
 created_at timestamptz not null default clock_timestamp(),
 uploaded_at timestamptz,
 upload_expires_at timestamptz not null default clock_timestamp()+interval '15 minutes',
 scanned_at timestamptz,
 scan_engine text check(length(scan_engine)<=256),
 scan_attempts integer not null default 0 check(scan_attempts>=0),
 scan_claim uuid,
 scan_lease_expires_at timestamptz,
 next_scan_at timestamptz not null default clock_timestamp(),
 error_code text check(error_code ~ '^[a-z0-9_]{1,64}$'),
 foreign key(request_id,case_id) references private.case_evidence_requests(id,case_id),
 unique(case_id,owner_id,upload_key),
 check(storage_path=case_id::text||'/'||id::text),
 check(status not in('queued','scanning','clean','blocked') or uploaded_at is not null),
 check(status not in('clean','blocked') or (scanned_at is not null and scan_engine is not null)),
 check((status='scanning' and scan_claim is not null and scan_lease_expires_at is not null) or (status<>'scanning' and scan_claim is null and scan_lease_expires_at is null))
);
create index case_files_history on private.case_files(case_id,created_at,id);
create index case_files_scan_queue on private.case_files(next_scan_at,id) where status='queued';
create index case_files_upload_expiry on private.case_files(upload_expires_at,id) where status='uploading';
create table private.case_file_cleanup (
 storage_path text primary key check(storage_path ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}$'),
 requested_at timestamptz not null default clock_timestamp(),
 status text not null default 'queued' check(status in('queued','removing','removed','failed')),
 attempts integer not null default 0 check(attempts>=0),
 next_attempt_at timestamptz not null default clock_timestamp(),
 claim_token uuid,
 lease_expires_at timestamptz,
 removed_at timestamptz,
 error_code text check(error_code ~ '^[a-z0-9_]{1,64}$'),
 check((status='removing' and claim_token is not null and lease_expires_at is not null) or (status<>'removing' and claim_token is null and lease_expires_at is null))
);
create function private.queue_case_file_cleanup() returns trigger language plpgsql security definer set search_path='' as $$
begin
 insert into private.case_file_cleanup(storage_path) values(old.storage_path)
 on conflict(storage_path) do nothing;
 return old;
end $$;
revoke all on function private.queue_case_file_cleanup() from public,anon,authenticated;
create trigger queue_case_file_cleanup before delete on private.case_files for each row execute function private.queue_case_file_cleanup();
create function private.check_case_file_owner() returns trigger language plpgsql set search_path='' as $$
declare expected uuid;
begin
 if new.request_id is null then
  select reporter_id into expected from public.cases where id=new.case_id;
 else
  select respondent_id into expected from private.case_evidence_requests where id=new.request_id and case_id=new.case_id;
 end if;
 if expected is distinct from new.owner_id then
  raise exception using errcode='23514',message='Supporting file must belong to the reporter or addressed respondent';
 end if;
 return new;
end $$;
revoke all on function private.check_case_file_owner() from public,anon,authenticated;
create trigger case_file_owner_scope before insert on private.case_files for each row execute function private.check_case_file_owner();
create trigger live_case_file_owner before insert on private.case_files for each row execute function private.guard_live_account_write('owner_id');
revoke all on private.case_files,private.case_file_cleanup from public,anon,authenticated;
grant select,insert on private.case_files to pitchside_api;
grant update(status,revision,uploaded_at,scanned_at,scan_engine,scan_attempts,scan_claim,scan_lease_expires_at,next_scan_at,error_code) on private.case_files to pitchside_api;
grant select,insert on private.case_file_cleanup to pitchside_api;
grant update(status,attempts,next_attempt_at,claim_token,lease_expires_at,removed_at,error_code) on private.case_file_cleanup to pitchside_api;
