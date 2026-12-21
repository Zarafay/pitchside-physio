-- Owner responses to Auth-owned risk notices. No public table surface.
create table private.security_activity_reports (
 id uuid primary key references private.outbox(id) on delete cascade,
 user_id uuid not null references public.profiles(id) on delete cascade,
 status text not null check(status in('recognised','open','in_review','resolved')),
 version integer not null check(version>0),
 incident_id uuid unique references private.operational_incidents(id),
 public_note text check(length(public_note) between 10 and 2000),
 created_at timestamptz not null default clock_timestamp(),
 updated_at timestamptz not null default clock_timestamp(),
 check((status='recognised')=(incident_id is null)),
 check((status='resolved')=(public_note is not null))
);
create index security_activity_owner on private.security_activity_reports(user_id,created_at,id);
create table private.security_activity_transitions (
 report_id uuid not null references private.security_activity_reports(id) on delete cascade,
 version integer not null check(version>0),
 action text not null check(action in('recognise','report','review','resolve')),
 actor_id uuid references public.profiles(id) on delete set null,
 public_note text,
 event_id uuid not null unique references private.outbox(id) on delete cascade,
 created_at timestamptz not null default clock_timestamp(),
 primary key(report_id,version)
);
alter table private.security_activity_reports enable row level security;
alter table private.security_activity_transitions enable row level security;
revoke all on private.security_activity_reports,private.security_activity_transitions from public,anon,authenticated;
grant select,insert,update,delete on private.security_activity_reports,private.security_activity_transitions to pitchside_api;

create function private.can_read_security_activity_notice(eid uuid,uid uuid) returns boolean
language sql stable security definer set search_path='' as $$
 select exists(select 1 from private.outbox e
 join private.security_activity_transitions t on t.event_id=e.id
 join private.security_activity_reports r on r.id=t.report_id
 join public.profiles p on p.id=r.user_id
 where e.id=eid and r.user_id=uid and e.resource_type='security_activity_report'
 and e.resource_id=r.id and e.recipient_ids=array[uid]
 and e.actor_id is not distinct from t.actor_id
 and e.metadata->>'report_version'=t.version::text
 and e.event_type=case t.action when 'recognise' then 'auth.activity_recognised'
 when 'report' then 'auth.activity_reported' when 'review' then 'auth.security_review_started'
 when 'resolve' then 'auth.security_review_resolved' end
 and p.account_state='active' and p.verification_status<>'suspended')
$$;
revoke all on function private.can_read_security_activity_notice(uuid,uuid) from public,anon,authenticated;
grant execute on function private.can_read_security_activity_notice(uuid,uuid) to pitchside_api;
do $$
declare definition text; anchor text:='when o.resource_type=''booking_detail_change''';
begin
 definition:=pg_get_functiondef('public.can_read_notification(uuid)'::regprocedure);
 if position(anchor in definition)=0 then raise exception 'Notification guard anchor missing'; end if;
 execute replace(definition,anchor,'when o.resource_type=''security_activity_report'' then private.can_read_security_activity_notice(o.id,n.user_id)'||chr(10)||anchor);
 definition:=pg_get_functiondef('private.finish_account_closure(uuid,uuid)'::regprocedure);
 anchor:='''booking_detail_agreements'',(select';
 if position(anchor in definition)=0 then raise exception 'Closure report anchor missing'; end if;
 execute replace(definition,anchor,'''security_activity_reports'',(select count(*) from private.security_activity_reports where user_id=uid),'||chr(10)||anchor);
end $$;
