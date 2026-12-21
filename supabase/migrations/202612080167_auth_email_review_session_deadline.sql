-- Session deadlines must use the send/review wall clock, including time spent
-- waiting on another transaction, rather than the review transaction start.
create or replace function private.review_auth_email(did uuid,actor uuid,sid uuid,rid uuid,operation text,expected integer,note text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare j private.auth_email_jobs; d private.auth_email_deliveries; prior private.auth_email_operations;
begin
 -- Actor profile first, like account closure. Recipient Auth/profile reads below
 -- acquire no row lock: deferred invalidation already serializes on the job.
 perform 1 from public.profiles where id=actor for share;
 if not exists(select 1 from public.profiles where id=actor and is_admin and account_state='active' and verification_status<>'suspended')
 or not exists(select 1 from private.active_auth_session(sid,actor) s where s.aal='aal2' and s.factor_status='verified')
 or not exists(select 1 from auth.sessions where id=sid and user_id=actor and (not_after is null or not_after>clock_timestamp()))
 or not exists(select 1 from auth.users where id=actor and deleted_at is null and (banned_until is null or banned_until<=clock_timestamp())) then
  raise exception 'Current MFA administrator required' using errcode='42501';
 end if;
 if did is null or rid is null or operation is null or operation not in('expedite','close') or expected is null or expected<1
 or note is null or note<>btrim(note) or length(note) not between 10 and 1000 then
  raise exception 'Invalid Auth email review command' using errcode='22023';
 end if;
 perform pg_advisory_xact_lock(hashtextextended('auth-email-review:'||rid::text,0));
 if not exists(select 1 from private.active_auth_session(sid,actor) s where s.aal='aal2' and s.factor_status='verified')
 or not exists(select 1 from auth.sessions where id=sid and user_id=actor and (not_after is null or not_after>clock_timestamp()))
 or not exists(select 1 from auth.users where id=actor and deleted_at is null and (banned_until is null or banned_until<=clock_timestamp()))
 then raise exception 'Current MFA administrator required' using errcode='42501'; end if;
 select * into prior from private.auth_email_operations where request_id=rid;
 if found then
  if (prior.delivery_id,prior.actor_id,prior.action,prior.prior_revision,prior.reason) is distinct from(did,actor,operation,expected,note) then
   raise exception 'Request reference already used for another review' using errcode='23514';
  end if;
  return jsonb_build_object('outcome',case when operation='close' then 'closed' else 'expedited' end,'replayed',true);
 end if;
 select q.* into j from private.auth_email_jobs q join private.auth_email_deliveries x on x.job_id=q.id where x.id=did for update of q;
 if not found then raise exception 'Auth email not found' using errcode='P0002'; end if;
 if not exists(select 1 from private.active_auth_session(sid,actor) s where s.aal='aal2' and s.factor_status='verified')
 or not exists(select 1 from auth.sessions where id=sid and user_id=actor and (not_after is null or not_after>clock_timestamp()))
 or not exists(select 1 from auth.users where id=actor and deleted_at is null and (banned_until is null or banned_until<=clock_timestamp()))
 then raise exception 'Current MFA administrator required' using errcode='42501'; end if;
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
