-- Technical credential/snapshot retention only; this never erases case content or consent.
create table private.guest_maintenance_policy (
 singleton boolean primary key default true check(singleton),
 version text not null check(length(version) between 1 and 80),
 session_grace_days integer not null check(session_grace_days between 1 and 30),
 unknown_request_days integer not null check(unknown_request_days between 7 and 90),
 snapshot_days integer not null check(snapshot_days between 7 and 365),
 batch_size integer not null check(batch_size between 1 and 100),
 last_completed_at timestamptz,
 sessions_retired bigint not null default 0,
 unknown_requests_removed bigint not null default 0,
 code_snapshots_removed bigint not null default 0,
 update_snapshots_removed bigint not null default 0
);
insert into private.guest_maintenance_policy(version,session_grace_days,unknown_request_days,snapshot_days,batch_size)
values('draft-guest-technical-retention-v1',1,7,30,100);
alter table private.guest_maintenance_policy enable row level security;
revoke all on private.guest_maintenance_policy from public,anon,authenticated,pitchside_api;
create policy guest_maintenance_read on private.guest_maintenance_policy for select to pitchside_api using(true);
grant select on private.guest_maintenance_policy to pitchside_api;

alter table private.guest_support_sessions alter column secret_hash drop not null;
alter table private.guest_support_sessions add column retired_at timestamptz;
alter table private.guest_support_sessions add constraint guest_session_retired_secret
 check((secret_hash is null)=(retired_at is not null));
alter table private.guest_support_challenges add column snapshot_removed_at timestamptz;
alter table private.guest_support_deliveries add column snapshot_removed_at timestamptz;
alter table private.guest_support_challenges add constraint guest_code_removed_snapshot
 check(snapshot_removed_at is null or num_nonnulls(smtp_message_id,smtp_content_hash,ops_capture_id)=0);
alter table private.guest_support_deliveries add constraint guest_update_removed_snapshot
 check(snapshot_removed_at is null or num_nonnulls(smtp_message_id,smtp_recipient,smtp_content_hash,ops_capture_id)=0);
create index guest_session_retirement_due on private.guest_support_sessions(expires_at,id) where retired_at is null;
create index guest_unknown_request_expiry on private.guest_support_challenges(expires_at,id) where contact_id is null;
create index guest_code_snapshot_expiry on private.guest_support_challenges(created_at,id) where snapshot_removed_at is null and mail_status in('accepted','suppressed','failed','ambiguous');
create index guest_update_snapshot_expiry on private.guest_support_deliveries(created_at,id) where snapshot_removed_at is null and status in('accepted','suppressed','failed','ambiguous');

create function private.maintain_guest_access() returns jsonb
language plpgsql security definer set search_path='' as $$
declare
 p private.guest_maintenance_policy%rowtype;
 t timestamptz:=clock_timestamp();
 ns integer:=0; nq integer:=0; nc integer:=0; nd integer:=0;
begin
 -- Multiple API/worker processes share the same bounded sweep; never queue behind another sweep.
 if not pg_try_advisory_xact_lock(hashtextextended('guest-technical-maintenance:v1',0)) then
  return jsonb_build_object('skipped',true);
 end if;
 select * into strict p from private.guest_maintenance_policy where singleton for share;
 with candidates as (
  select id from private.guest_support_sessions
  where retired_at is null and expires_at<t-p.session_grace_days*interval '1 day'
  order by expires_at,id for update skip locked limit p.batch_size
 ) update private.guest_support_sessions s set secret_hash=null,retired_at=t
 from candidates c where s.id=c.id;
 get diagnostics ns=row_count;

 -- Only anonymous, never-sent decoys can disappear. Real mailbox proof and receipt IDs remain.
 with candidates as (
  select q.id from private.guest_support_challenges q
  where q.contact_id is null and q.mail_status='suppressed' and q.verified_at is null
   and q.send_started_at is null and q.smtp_message_id is null and q.claim_token is null
   and q.expires_at<t-p.unknown_request_days*interval '1 day'
   and not exists(select 1 from private.guest_support_sessions s where s.challenge_id=q.id)
   and not exists(select 1 from private.guest_support_preferences s where s.proof_id=q.id)
   and not exists(select 1 from private.guest_support_deliveries s where s.proof_id=q.id)
   and not exists(select 1 from private.guest_mail_operations o where o.kind='verification' and o.delivery_id=q.id)
  order by q.expires_at,q.id for update skip locked limit p.batch_size
 ) delete from private.guest_support_challenges q using candidates c where q.id=c.id;
 get diagnostics nq=row_count;

 with candidates as (
  select id from private.guest_support_challenges
  where snapshot_removed_at is null and claim_token is null and lease_expires_at is null
   and (mail_status in('accepted','suppressed') or (mail_status in('failed','ambiguous') and ops_closed_at is not null))
   and greatest(created_at,expires_at,send_started_at,ops_closed_at,ops_reconciled_at)<t-p.snapshot_days*interval '1 day'
   and num_nonnulls(smtp_message_id,smtp_content_hash,ops_capture_id)>0
  order by created_at,id for update skip locked limit p.batch_size
 ) update private.guest_support_challenges q set smtp_message_id=null,smtp_content_hash=null,ops_capture_id=null,snapshot_removed_at=t
 from candidates c where q.id=c.id;
 get diagnostics nc=row_count;

 with candidates as (
  select id from private.guest_support_deliveries
  where snapshot_removed_at is null and claim_token is null and lease_expires_at is null
   and (status in('accepted','suppressed') or (status in('failed','ambiguous') and ops_closed_at is not null))
   and greatest(created_at,expires_at,smtp_started_at,ops_closed_at,ops_reconciled_at)<t-p.snapshot_days*interval '1 day'
   and num_nonnulls(smtp_message_id,smtp_recipient,smtp_content_hash,ops_capture_id)>0
  order by created_at,id for update skip locked limit p.batch_size
 ) update private.guest_support_deliveries d set smtp_message_id=null,smtp_recipient=null,smtp_content_hash=null,ops_capture_id=null,snapshot_removed_at=t
 from candidates c where d.id=c.id;
 get diagnostics nd=row_count;
 update private.guest_maintenance_policy set last_completed_at=t,
  sessions_retired=sessions_retired+ns,unknown_requests_removed=unknown_requests_removed+nq,
  code_snapshots_removed=code_snapshots_removed+nc,update_snapshots_removed=update_snapshots_removed+nd
 where singleton;
 return jsonb_build_object('skipped',false,'policy_version',p.version,'sessions_retired',ns,
  'unknown_requests_removed',nq,'code_snapshots_removed',nc,'update_snapshots_removed',nd);
end $$;
revoke all on function private.maintain_guest_access() from public,anon,authenticated;
grant execute on function private.maintain_guest_access() to pitchside_api;
