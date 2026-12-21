-- Private written evidence, retained with the case. Never client-readable.
alter table public.cases add column review_version integer not null default 1 check(review_version>0);
create function private.case_review_version() returns trigger language plpgsql set search_path='' as $$
begin
 if (new.status,new.resolution) is distinct from (old.status,old.resolution) then
  new.review_version:=old.review_version+1;
 end if;
 return new;
end $$;
revoke all on function private.case_review_version() from public,anon,authenticated;
create trigger case_review_version before update of status,resolution on public.cases for each row execute function private.case_review_version();
create table private.case_evidence_requests (
 id uuid primary key default gen_random_uuid(),
 case_id uuid not null references public.cases on delete cascade,
 respondent_id uuid not null references public.profiles,
 requested_by uuid not null references public.profiles,
 request_key uuid not null,
 question text not null check(length(question) between 10 and 4000),
 response text check(length(response) between 10 and 8000),
 status text not null default 'awaiting' check(status in('awaiting','answered','withdrawn')),
 revision integer not null default 1 check(revision>0),
 due_at timestamptz not null,
 created_at timestamptz not null default clock_timestamp(),
 responded_at timestamptz,
 withdrawn_at timestamptz,
 policy_version text not null,
 unique(case_id,request_key),
 check(due_at>created_at),
 check((status='answered')=(response is not null and responded_at is not null)),
 check((status='withdrawn')=(withdrawn_at is not null))
);
create unique index case_evidence_one_awaiting on private.case_evidence_requests(case_id,respondent_id) where status='awaiting';
create index case_evidence_history on private.case_evidence_requests(case_id,created_at,id);
create index case_evidence_due on private.case_evidence_requests(due_at,id) where status='awaiting';
create table private.case_evidence_reminders (
 request_id uuid not null references private.case_evidence_requests on delete cascade,
 revision integer not null,
 phase text not null check(phase in('due_soon','overdue')),
 created_at timestamptz not null default clock_timestamp(),
 primary key(request_id,revision,phase)
);
revoke all on private.case_evidence_requests,private.case_evidence_reminders from public,anon,authenticated;
grant select,insert on private.case_evidence_requests,private.case_evidence_reminders to pitchside_api;
grant update(response,status,revision,responded_at,withdrawn_at) on private.case_evidence_requests to pitchside_api;
create trigger live_case_evidence_respondent before insert on private.case_evidence_requests for each row execute function private.guard_live_account_write('respondent_id');
create trigger live_case_evidence_requester before insert on private.case_evidence_requests for each row execute function private.guard_live_account_write('requested_by');
create trigger live_case_evidence_reply before update of response on private.case_evidence_requests for each row when(new.response is distinct from old.response) execute function private.guard_live_account_write('respondent_id');
