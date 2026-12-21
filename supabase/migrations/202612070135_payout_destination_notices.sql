-- Only minimized hashes are retained. Initial observation establishes a baseline;
-- later verified changes produce immutable owner-only security receipts.
create table private.connect_destination_snapshots (
 connect_id uuid primary key references private.connect_accounts,
 revision integer not null check(revision>0),
 digest text not null check(digest ~ '^[a-f0-9]{64}$'),
 destination_count integer not null check(destination_count between 0 and 1000),
 checked_at timestamptz not null default clock_timestamp()
);
create table private.connect_destination_changes (
 id uuid primary key default gen_random_uuid(),
 connect_id uuid not null references private.connect_accounts,
 revision integer not null check(revision>1),
 previous_digest text not null check(previous_digest ~ '^[a-f0-9]{64}$'),
 current_digest text not null check(current_digest ~ '^[a-f0-9]{64}$'),
 previous_count integer not null check(previous_count between 0 and 1000),
 current_count integer not null check(current_count between 0 and 1000),
 created_at timestamptz not null default clock_timestamp(),
 unique(connect_id,revision),
 check(previous_digest<>current_digest)
);
create index connect_destination_history on private.connect_destination_changes(connect_id,created_at desc,id);
alter table private.connect_destination_snapshots enable row level security;
alter table private.connect_destination_changes enable row level security;
create policy runtime on private.connect_destination_snapshots to pitchside_api using(true);
create policy runtime on private.connect_destination_changes to pitchside_api using(true);
revoke all on private.connect_destination_snapshots,private.connect_destination_changes from public,anon,authenticated,pitchside_api;
grant select on private.connect_destination_snapshots,private.connect_destination_changes to pitchside_api;

create function private.record_connect_destinations(cid uuid,token uuid,expected_generation bigint,new_digest text,new_count integer)
 returns uuid language plpgsql security definer set search_path='' as $$
declare a private.connect_accounts; s private.connect_destination_snapshots; result uuid;
begin
 select * into a from private.connect_accounts where id=cid;
 perform 1 from public.profiles where id=a.user_id and account_state='active' and verification_status<>'suspended' and is_practitioner for share;
 if not found then raise exception 'Active practitioner required' using errcode='42501'; end if;
 select * into a from private.connect_accounts where id=cid for update;
 if a.account_id is null or token is null or a.sync_token is distinct from token or a.generation is distinct from expected_generation
  or a.sync_lease_until is null or a.sync_lease_until<=clock_timestamp() then
  raise exception 'Payout destination observation expired' using errcode='23514'; end if;
 if new_digest is null or new_digest !~ '^[a-f0-9]{64}$' or new_count is null or new_count<0 or new_count>1000 then
  raise exception 'Invalid minimized destination observation' using errcode='23514'; end if;
 select * into s from private.connect_destination_snapshots where connect_id=cid for update;
 if not found then
  insert into private.connect_destination_snapshots(connect_id,revision,digest,destination_count) values(cid,1,new_digest,new_count);
  return null;
 end if;
 if s.digest=new_digest then
  if s.destination_count<>new_count then raise exception 'Destination snapshot count conflict' using errcode='23514'; end if;
  update private.connect_destination_snapshots set checked_at=clock_timestamp() where connect_id=cid;
  return null;
 end if;
 insert into private.connect_destination_changes(connect_id,revision,previous_digest,current_digest,previous_count,current_count)
  values(cid,s.revision+1,s.digest,new_digest,s.destination_count,new_count) returning id into result;
 update private.connect_destination_snapshots set revision=s.revision+1,digest=new_digest,destination_count=new_count,checked_at=clock_timestamp() where connect_id=cid;
 return result;
end $$;
revoke all on function private.record_connect_destinations(uuid,uuid,bigint,text,integer) from public,anon,authenticated;
grant execute on function private.record_connect_destinations(uuid,uuid,bigint,text,integer) to pitchside_api;

create function private.can_read_payout_detail_notice(eid uuid,uid uuid) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from private.outbox e join private.connect_destination_changes c on c.id=e.resource_id
 join private.connect_accounts a on a.id=c.connect_id join public.profiles p on p.id=a.user_id
 where e.id=eid and e.event_type='payout.details_changed' and e.resource_type='connect_destination_change' and e.actor_id is null
 and a.user_id=uid and uid=any(e.recipient_ids) and p.account_state='active' and p.verification_status<>'suspended' and p.is_practitioner)
$$;
revoke all on function private.can_read_payout_detail_notice(uuid,uuid) from public,anon,authenticated;
grant execute on function private.can_read_payout_detail_notice(uuid,uuid) to pitchside_api;

-- Extend the current guard without replacing unrelated permission branches.
do $$
declare definition text; anchor text:= 'when o.event_type in(''connect.ready'',''connect.action_required'')';
begin
 definition:=pg_get_functiondef('public.can_read_notification(uuid)'::regprocedure);
 if position(anchor in definition)=0 then raise exception 'Notification guard anchor missing'; end if;
 definition:=replace(definition,anchor,'when o.event_type=''payout.details_changed'' then private.can_read_payout_detail_notice(o.id,n.user_id)'||chr(10)||anchor);
 execute definition;
 definition:=pg_get_functiondef('private.finish_account_closure(uuid,uuid)'::regprocedure);
 anchor:='''unexpired_email_security_notices'',(select';
 if position(anchor in definition)=0 then raise exception 'Closure report anchor missing'; end if;
 definition:=replace(definition,anchor,'''payout_destination_security_receipts'',(select count(*) from private.connect_destination_changes d join private.connect_accounts a on a.id=d.connect_id where a.user_id=uid),'||chr(10)||anchor);
 execute definition;
end $$;
