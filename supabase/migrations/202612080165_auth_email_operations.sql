-- Operations can only advance an existing retry or close a terminal review.
-- They never restore a purged credential, reset attempts or assert delivery.
alter table private.auth_email_jobs add column ops_revision integer not null default 1 check(ops_revision>0);
alter table private.auth_email_jobs add column ops_expedite_count smallint not null default 0 check(ops_expedite_count between 0 and 2);
alter table private.auth_email_deliveries add column ops_closed_at timestamptz;
create table private.auth_email_operations (
 request_id uuid primary key,
 delivery_id uuid not null references private.auth_email_deliveries(id) on delete cascade,
 actor_id uuid not null,
 action text not null check(action in('expedite','close')),
 prior_revision integer not null check(prior_revision>0),
 reason text not null check(length(reason) between 10 and 1000),
 created_at timestamptz not null default clock_timestamp()
);
revoke all on private.auth_email_operations from public,anon,authenticated,pitchside_api,supabase_auth_admin;
grant select on private.auth_email_operations to pitchside_api;

create function private.auth_email_job_revision() returns trigger
language plpgsql set search_path='' as $$
begin
 if new is distinct from old then new.ops_revision:=old.ops_revision+1; end if;
 return new;
end $$;
create trigger auth_email_job_revision before update on private.auth_email_jobs for each row execute function private.auth_email_job_revision();
create function private.auth_email_delivery_revision() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if new is distinct from old then
  update private.auth_email_jobs set ops_revision=ops_revision+1 where id=new.job_id;
 end if;
 return null;
end $$;
create trigger auth_email_delivery_revision after update on private.auth_email_deliveries for each row execute function private.auth_email_delivery_revision();
revoke all on function private.auth_email_job_revision(),private.auth_email_delivery_revision() from public,anon,authenticated,pitchside_api,supabase_auth_admin;

create function private.review_auth_email(did uuid,actor uuid,sid uuid,rid uuid,operation text,expected integer,note text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare j private.auth_email_jobs; d private.auth_email_deliveries; prior private.auth_email_operations;
begin
 -- Actor profile first, like account closure. Recipient Auth/profile reads below
 -- acquire no row lock: deferred invalidation already serializes on the job.
 perform 1 from public.profiles where id=actor for share;
 if not exists(select 1 from public.profiles where id=actor and is_admin and account_state='active' and verification_status<>'suspended')
 or not exists(select 1 from private.active_auth_session(sid,actor) s where s.aal='aal2' and s.factor_status='verified')
 or not exists(select 1 from auth.users where id=actor and deleted_at is null and (banned_until is null or banned_until<=clock_timestamp())) then
  raise exception 'Current MFA administrator required' using errcode='42501';
 end if;
 if did is null or rid is null or operation is null or operation not in('expedite','close') or expected is null or expected<1
 or note is null or note<>btrim(note) or length(note) not between 10 and 1000 then
  raise exception 'Invalid Auth email review command' using errcode='22023';
 end if;
 perform pg_advisory_xact_lock(hashtextextended('auth-email-review:'||rid::text,0));
 select * into prior from private.auth_email_operations where request_id=rid;
 if found then
  if (prior.delivery_id,prior.actor_id,prior.action,prior.prior_revision,prior.reason) is distinct from(did,actor,operation,expected,note) then
   raise exception 'Request reference already used for another review' using errcode='23514';
  end if;
  return jsonb_build_object('outcome',case when operation='close' then 'closed' else 'expedited' end,'replayed',true);
 end if;
 select q.* into j from private.auth_email_jobs q join private.auth_email_deliveries x on x.job_id=q.id where x.id=did for update of q;
 if not found then raise exception 'Auth email not found' using errcode='P0002'; end if;
 select * into d from private.auth_email_deliveries where id=did for update;
 if j.ops_revision<>expected or d.ops_closed_at is not null then
  raise exception 'Auth email changed; refresh before reviewing' using errcode='23514';
 end if;
 if operation='close' then
  if d.status not in('failed','ambiguous') then raise exception 'Only failed or uncertain delivery can be closed' using errcode='23514'; end if;
  update private.auth_email_deliveries set ops_closed_at=clock_timestamp() where id=did;
 else
  if d.status<>'queued' or d.attempts>=6 or d.ciphertext is null or d.binding_digest is null or j.claim_token is not null
   or j.expires_at<=clock_timestamp() or j.next_attempt_at<=clock_timestamp() or j.ops_expedite_count>=2
   or private.auth_email_block_reason(j,d) is not null then
   raise exception 'Email is not eligible for an earlier queue check' using errcode='23514';
  end if;
  -- The normal worker rechecks every member and reserves shared quota. A group
  -- can contain two addresses; this advances the group, never a direct send.
  update private.auth_email_jobs set next_attempt_at=clock_timestamp(),ops_expedite_count=ops_expedite_count+1 where id=j.id;
 end if;
 insert into private.auth_email_operations(request_id,delivery_id,actor_id,action,prior_revision,reason) values(rid,did,actor,operation,expected,note);
 insert into private.audit(actor_id,event,resource_id,detail) values(actor,'auth_email.reviewed',did,jsonb_build_object('action',operation,'request_id',rid,'revision',expected));
 return jsonb_build_object('outcome',case when operation='close' then 'closed' else 'expedited' end,'replayed',false);
end $$;
revoke all on function private.review_auth_email(uuid,uuid,uuid,uuid,text,integer,text) from public,anon,authenticated,supabase_auth_admin;
grant execute on function private.review_auth_email(uuid,uuid,uuid,uuid,text,integer,text) to pitchside_api;

alter table private.operational_incidents drop constraint operational_incidents_component_check;
alter table private.operational_incidents add constraint operational_incidents_component_check check(component in('outbox','email','auth_email','guest_email','push','worker','backup','security','bank_payout'));
