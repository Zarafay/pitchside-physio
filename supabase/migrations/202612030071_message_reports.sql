-- Report evidence is only available through authenticated application review.
create table private.message_reports (
 id uuid primary key default gen_random_uuid(),
 message_id uuid not null references public.messages on delete cascade,
 reporter_id uuid not null references public.profiles on delete cascade,
 category text not null check(category in ('abuse','privacy','spam','safety','other')),
 description text not null check(length(description)<=2000),
 status text not null default 'open' check(status in ('open','reviewing','dismissed','removed')),
 revision integer not null default 1 check(revision>0),
 created_at timestamptz not null default clock_timestamp(),
 reviewed_at timestamptz,
 reviewed_by uuid references public.profiles on delete set null,
 evidence_cleared_at timestamptz,
 unique(reporter_id,message_id)
);
create index message_reports_intake on private.message_reports(reporter_id,created_at);
create index message_reports_queue on private.message_reports(status,created_at,id);
create table private.message_report_reviews (
 id uuid primary key default gen_random_uuid(),
 report_id uuid not null references private.message_reports on delete cascade,
 revision integer not null,
 action text not null check(action in ('reviewing','dismissed','removed')),
 actor_id uuid references public.profiles on delete set null,
 internal_note text not null check(length(internal_note)<=2000),
 created_at timestamptz not null default clock_timestamp(),
 unique(report_id,revision)
);
revoke all on private.message_reports,private.message_report_reviews from public,anon,authenticated;
grant select,insert on private.message_reports,private.message_report_reviews to pitchside_api;
grant update(status,revision,reviewed_at,reviewed_by) on private.message_reports to pitchside_api;
create trigger live_message_report before insert on private.message_reports
 for each row execute function private.guard_live_account_write('reporter_id');

-- Account closure clears free text associated with that person's report or
-- authored message. Keep generic decisions, references and audit timestamps.
create function private.clear_closed_message_report_evidence() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 update private.message_reports r set description='',evidence_cleared_at=clock_timestamp()
 where r.reporter_id=new.id or exists(select 1 from public.messages m where m.id=r.message_id and m.author_id=new.id);
 update private.message_report_reviews v set internal_note=''
 where v.actor_id=new.id or exists(select 1 from private.message_reports r join public.messages m on m.id=r.message_id
  where r.id=v.report_id and (r.reporter_id=new.id or m.author_id=new.id));
 return new;
end $$;
revoke all on function private.clear_closed_message_report_evidence() from public,anon,authenticated,pitchside_api;
create trigger closed_message_report_evidence after update of account_state on public.profiles
 for each row when(new.account_state='closed' and old.account_state is distinct from new.account_state)
 execute function private.clear_closed_message_report_evidence();
