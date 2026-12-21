-- Auth provider evidence contains no plaintext address, token, code or content.
create table private.auth_email_attempts (
 id uuid primary key,
 delivery_id uuid not null references private.auth_email_deliveries(id) on delete cascade,
 claim_token uuid not null,
 provider_scope text not null check(length(provider_scope) between 1 and 1024),
 recipient_digest bytea not null check(octet_length(recipient_digest)=32),
 started_at timestamptz not null,
 provider_id text check(provider_id ~ '^[A-Za-z0-9_-]{1,200}$'),
 response_outcome text check(response_outcome in('accepted','retryable','failed','ambiguous')),
 unique(provider_scope,provider_id)
);
create index auth_email_attempt_history on private.auth_email_attempts(delivery_id,started_at,id);
create table private.auth_email_receipts (
 topic_arn text not null,
 message_id uuid not null,
 attempt_id uuid not null references private.auth_email_attempts(id) on delete cascade,
 provider_id text not null check(provider_id ~ '^[A-Za-z0-9_-]{1,200}$'),
 event_type text not null check(event_type in('Send','Delivery','DeliveryDelay','Bounce','Complaint','Reject','Rendering Failure')),
 occurred_at timestamptz not null,
 bounce_type text check(bounce_type in('Permanent','Transient','Undetermined')),
 digest text not null check(digest ~ '^[a-f0-9]{64}$'),
 created_at timestamptz not null default clock_timestamp(),
 primary key(topic_arn,message_id)
);
create index auth_email_receipt_attempt on private.auth_email_receipts(attempt_id,occurred_at);
alter table private.auth_email_deliveries
 add column feedback_status text check(feedback_status in('accepted','delivered','delayed','bounced','complained','rejected','review')),
 add column feedback_at timestamptz;
alter table private.auth_email_deliveries drop constraint auth_email_deliveries_invalidated_reason_check;
alter table private.auth_email_deliveries add constraint auth_email_deliveries_invalidated_reason_check check(invalidated_reason in('account_unavailable','credential_changed','recipient_suppressed'));
alter table private.auth_email_deliveries drop constraint auth_email_deliveries_error_code_check;
alter table private.auth_email_deliveries add constraint auth_email_deliveries_error_code_check check(error_code in('capacity','preflight','invalid_payload','provider_rejected','acceptance_uncertain','expired','superseded','account_unavailable','credential_changed','recipient_suppressed'));
revoke all on private.auth_email_attempts,private.auth_email_receipts from public,anon,authenticated,pitchside_api,supabase_auth_admin;
grant select on private.auth_email_attempts,private.auth_email_receipts to pitchside_api;

-- Existing queued ciphertext need not be decrypted or rewritten during upgrade.
-- Bind its recipient from current Auth state at the already-fenced boundary.
create or replace function private.start_auth_email(jid uuid,token uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare j private.auth_email_jobs%rowtype; d private.auth_email_deliveries%rowtype; decision jsonb; scope jsonb; now_at timestamptz; recipient text;
begin
 select * into j from private.auth_email_jobs where id=jid for update;
 if not found or j.claim_token is distinct from token or j.claim_token is null or j.lease_expires_at<=clock_timestamp() or j.expires_at<=clock_timestamp() then return jsonb_build_object('outcome','invalid'); end if;
 if not exists(select 1 from private.auth_email_deliveries where job_id=jid and status='sending') or exists(select 1 from private.auth_email_deliveries where job_id=jid and status='sending' and send_started_at is not null) then return jsonb_build_object('outcome','invalid'); end if;
 perform private.reconcile_auth_email_job(jid);
 select * into j from private.auth_email_jobs where id=jid;
 if j.claim_token is distinct from token or not exists(select 1 from private.auth_email_deliveries where job_id=jid and status='sending') then return jsonb_build_object('outcome','suppressed'); end if;
 if j.provider='ses' then
  begin scope:=j.provider_scope::jsonb; exception when others then return jsonb_build_object('outcome','invalid'); end;
  if jsonb_typeof(scope) is distinct from 'array' or jsonb_array_length(scope)<>4 or jsonb_typeof(scope->0) is distinct from 'string' or jsonb_typeof(scope->1) is distinct from 'string' or jsonb_typeof(scope->2) is distinct from 'string' or jsonb_typeof(scope->3) is distinct from 'string'
  or (scope->>0)!~'^[a-z]{2}-[a-z]+-[0-9]$' or (scope->>1)!~'^[0-9]{12}$' or (scope->>2)!~'^[A-Za-z0-9_-]{1,64}$' or scope->>3<>'pitchsidephysio.ie' then return jsonb_build_object('outcome','invalid'); end if;
  begin
   for d in select * from private.auth_email_deliveries where job_id=jid and status='sending' order by ordinal for update loop
    decision:=private.reserve_email_capacity_internal(scope->>1,scope->>0,'auth',d.id,d.attempt_token,'auth');
    if decision->>'outcome'='deferred' then raise exception 'Capacity wait' using errcode='P0002'; end if;
    if decision->>'outcome'<>'allowed' then raise exception 'Auth capacity binding invalid'; end if;
   end loop;
  exception when no_data_found then
   -- Roll back ALL recipient charges for this group before committing the wait.
   update private.auth_email_deliveries set status='queued',attempts=attempts-1,attempt_token=null,error_code='capacity' where job_id=jid and status='sending';
   update private.auth_email_jobs set claim_token=null,lease_expires_at=null,next_attempt_at=(decision->>'retry_at')::timestamptz where id=jid;
   return jsonb_build_object('outcome','deferred');
  end;
 end if;
 if j.lease_expires_at<=clock_timestamp() or j.expires_at<=clock_timestamp() then raise exception 'Auth email claim expired' using errcode='40001'; end if;
 update private.auth_email_deliveries set send_started_at=clock_timestamp() where job_id=jid and status='sending';
 if j.provider='ses' then
  for d in select * from private.auth_email_deliveries where job_id=jid and status='sending' order by ordinal loop
   select case when j.action='email_change' and d.ordinal=1 then email_change else email end into recipient from auth.users where id=j.user_id;
   if coalesce(recipient,'')='' then raise exception 'Auth recipient unavailable' using errcode='40001'; end if;
   insert into private.auth_email_attempts(id,delivery_id,claim_token,provider_scope,recipient_digest,started_at)
   values(d.attempt_token,d.id,token,j.provider_scope,extensions.digest(lower(btrim(recipient)),'sha256'),d.send_started_at);
  end loop;
 end if;

 if j.expires_at<=clock_timestamp() or j.lease_expires_at<=clock_timestamp() then raise exception 'Auth email claim expired' using errcode='40001'; end if;
 return jsonb_build_object('outcome','started','deliveries',(select jsonb_agg(jsonb_build_object('id',id,'attempt_token',attempt_token) order by ordinal) from private.auth_email_deliveries where job_id=jid and status='sending'));
end $$;

create or replace function private.auth_email_block_reason(j private.auth_email_jobs,d private.auth_email_deliveries) returns text
language plpgsql security definer set search_path='' as $$
declare u auth.users%rowtype; address text; token text;
begin
 if d.invalidated_at is not null then return d.invalidated_reason; end if;
 select * into u from auth.users where id=j.user_id;
 if not found or u.deleted_at is not null or u.banned_until>clock_timestamp()
 or exists(select 1 from public.profiles where id=j.user_id and (account_state<>'active' or verification_status='suspended')) then return 'account_unavailable'; end if;
 address:=u.email;
 case j.action
  when 'signup','email','invite' then
   if u.email_confirmed_at is not null then return 'credential_changed'; end if;
   token:=u.confirmation_token;
  when 'recovery','magiclink' then token:=u.recovery_token;
  when 'reauthentication' then token:=u.reauthentication_token;
  when 'email_change' then
   if d.ordinal=0 then token:=u.email_change_token_current;
   else address:=u.email_change; token:=u.email_change_token_new; end if;
  else return 'credential_changed';
 end case;
 if coalesce(address,'')='' or coalesce(token,'')='' or d.binding_digest is null
 or d.binding_digest is distinct from extensions.digest(jsonb_build_array(lower(address),token)::text,'sha256') then return 'credential_changed'; end if;
 if exists(select 1 from private.email_suppressions where lower(email)=lower(btrim(address))) then return 'recipient_suppressed'; end if;
 return null;
end $$;

create function private.mark_auth_email_feedback_review(did uuid) returns void
language plpgsql security definer set search_path='' as $$
declare jid uuid;
begin
 select job_id into jid from private.auth_email_deliveries where id=did;
 -- Caller owns the parent before child locks.
 update private.auth_email_deliveries set status='ambiguous',feedback_status='review',error_code='acceptance_uncertain',
 ciphertext=null,binding_digest=null,ops_closed_at=null where id=did;
 update private.auth_email_jobs set claim_token=null,lease_expires_at=null where id=jid
 and not exists(select 1 from private.auth_email_deliveries where job_id=jid and status='sending');
end $$;
create function private.hold_auth_email_feedback(queue text,message text,hash text,why text,did uuid default null) returns text
language plpgsql security definer set search_path='' as $$
begin
 insert into private.email_feedback_holds(queue_arn,message_id,digest,reason) values(queue,message,hash,why) on conflict do nothing;
 if found and did is not null then perform private.mark_auth_email_feedback_review(did); end if;
 return 'held';
end $$;

create function private.bind_auth_email_response(did uuid,attempt uuid,pid text) returns boolean
language plpgsql security definer set search_path='' as $$
declare a private.auth_email_attempts;
begin
 select * into a from private.auth_email_attempts where id=attempt and delivery_id=did for update;
 if not found or pid is null or pid!~'^[A-Za-z0-9_-]{1,200}$' then return false; end if;
 perform pg_advisory_xact_lock(hashtextextended('ses-id:'||a.provider_scope||':'||pid,0));
 if (a.provider_id is not null and a.provider_id<>pid)
 or exists(select 1 from private.auth_email_attempts where provider_scope=a.provider_scope and provider_id=pid and id<>attempt)
 or exists(select 1 from private.email_provider_attempts where provider_scope=a.provider_scope and provider_id=pid) then
  perform private.mark_auth_email_feedback_review(did); return false;
 end if;
 update private.auth_email_attempts set provider_id=pid where id=attempt and provider_id is null;
 return true;
end $$;

create or replace function private.finish_auth_email(jid uuid,token uuid,did uuid,attempt uuid,result text,pid text default null) returns boolean
language plpgsql security definer set search_path='' as $$
declare j private.auth_email_jobs; d private.auth_email_deliveries; a private.auth_email_attempts; state text;
begin
 if result is null or result not in('accepted','retryable','failed','ambiguous','invalid_payload','preflight') then return false; end if;
 select * into j from private.auth_email_jobs where id=jid for update;
 if not found then return false; end if;
 select * into d from private.auth_email_deliveries where id=did and job_id=jid for update;
 if not found then return false; end if;
 select * into a from private.auth_email_attempts where id=attempt and delivery_id=did and claim_token=token for update;
 if found then
  if result not in('accepted','retryable','failed','ambiguous') then return false; end if;
  -- Journal a late HTTP identity, without treating the stale lease as permission
  -- to finalize delivery. A subsequent trusted receipt can reconcile it.
  if result='accepted' and not private.bind_auth_email_response(did,attempt,pid) then return false; end if;
  if a.response_outcome is not null and a.response_outcome<>result then
   perform private.mark_auth_email_feedback_review(did); return false;
  end if;
  update private.auth_email_attempts set response_outcome=result where id=attempt and response_outcome is null;
  if result in('retryable','failed') and exists(select 1 from private.auth_email_receipts where attempt_id=attempt) then
   perform private.mark_auth_email_feedback_review(did); return false;
  end if;
  if d.feedback_status='review' then return false; end if;
  if d.attempt_token=attempt and exists(select 1 from private.auth_email_receipts where attempt_id=attempt) then return true; end if;
 elsif j.provider='ses' and d.send_started_at is not null then return false;
 end if;
 if j.claim_token is distinct from token or j.claim_token is null or j.lease_expires_at<=clock_timestamp() then return false; end if;
 perform private.reconcile_auth_email_job(jid);
 select * into d from private.auth_email_deliveries where id=did and job_id=jid for update;
 if not found or d.attempt_token is distinct from attempt or d.status<>'sending' then return false; end if;
 if result in('accepted','retryable','ambiguous') and d.send_started_at is null then return false; end if;
 if result in('preflight','invalid_payload') and d.send_started_at is not null then return false; end if;
 if result='accepted' and (pid is null or pid!~'^[A-Za-z0-9_.@<>-]{1,200}$') then return false; end if;
 state:=case when result='accepted' then 'accepted' when result='ambiguous' then 'ambiguous' when d.invalidated_at is not null then 'suppressed' when result in('preflight','retryable') and d.attempts<6 and j.expires_at>clock_timestamp() then 'queued' else 'failed' end;
 update private.auth_email_deliveries set status=state,provider_id=case when result='accepted' then pid else null end,
 ciphertext=case when state='queued' then ciphertext else null end,
 binding_digest=case when state='queued' then binding_digest else null end,
 error_code=case when state='suppressed' then d.invalidated_reason when result='accepted' then null when result='ambiguous' then 'acceptance_uncertain' when result='invalid_payload' then 'invalid_payload' when result='preflight' then 'preflight' else 'provider_rejected' end where id=did;
 if not exists(select 1 from private.auth_email_deliveries where job_id=jid and status='sending') then
  update private.auth_email_jobs set claim_token=null,lease_expires_at=null,next_attempt_at=clock_timestamp()+interval '15 seconds' where id=jid;
 end if;
 return true;
end $$;
revoke all on function private.finish_auth_email(uuid,uuid,uuid,uuid,text,text) from public,anon,authenticated,supabase_auth_admin;
grant execute on function private.finish_auth_email(uuid,uuid,uuid,uuid,text,text) to pitchside_api;

-- n is the strict normalized event; raw provider bodies/headers never persist.
create function private.apply_auth_email_feedback(scope text,topic text,queue text,queue_message text,n jsonb) returns text
language plpgsql security definer set search_path='' as $$
declare j private.auth_email_jobs; d private.auth_email_deliveries; a private.auth_email_attempts;
 prior private.auth_email_receipts; hash text; recipient text; feedback_state text; stamp timestamptz;
 event_id uuid; attempt uuid; did uuid; pid text; kind text; occurred timestamptz; sent timestamptz; bounce text;
begin
 hash:=encode(extensions.digest(n::text,'sha256'),'hex');
 begin
  event_id:=(n->>'messageId')::uuid;attempt:=(n->>'attempt')::uuid;did:=(n->>'delivery')::uuid;
  pid:=n->>'providerId';kind:=n->>'eventType';occurred:=(n->>'occurred')::timestamptz;sent:=(n->>'mailTime')::timestamptz;
  recipient:=lower(btrim(n->>'recipient'));bounce:=n->>'bounceType';
  if n->>'family' is distinct from 'auth' or event_id is null or attempt is null or did is null or pid is null
  or pid!~'^[A-Za-z0-9_-]{1,200}$' or kind is null or kind not in('Send','Delivery','DeliveryDelay','Bounce','Complaint','Reject','Rendering Failure')
  or occurred is null or sent is null or recipient is null or length(recipient) not between 3 and 320
  or queue_message is null or length(queue_message) not between 1 and 200
  or (kind='Bounce' and (bounce is null or bounce not in('Permanent','Transient','Undetermined'))) then
   raise exception 'Invalid normalized Auth event';
  end if;
 exception when others then
  return private.hold_auth_email_feedback(queue,queue_message,hash,'invalid_event');
 end;
 perform pg_advisory_xact_lock(hashtextextended('ses-receipt:'||topic||':'||event_id::text,0));
 select q.* into j from private.auth_email_jobs q join private.auth_email_deliveries x on x.job_id=q.id where x.id=did for update of q;
 if not found then return private.hold_auth_email_feedback(queue,queue_message,hash,'unknown_attempt'); end if;
 select * into d from private.auth_email_deliveries where id=did for update;
 select * into a from private.auth_email_attempts where id=attempt for update;
 if not found then return private.hold_auth_email_feedback(queue,queue_message,hash,'unknown_attempt'); end if;
 if j.provider<>'ses' or a.delivery_id<>did or j.provider_scope<>scope or a.provider_scope<>scope
 or a.recipient_digest<>extensions.digest(recipient,'sha256') then
  return private.hold_auth_email_feedback(queue,queue_message,hash,'mismatched_attempt');
 end if;
 select * into prior from private.auth_email_receipts where topic_arn=topic and message_id=event_id;
 if found then
  if prior.digest=hash then return 'duplicate'; end if;
  return private.hold_auth_email_feedback(queue,queue_message,hash,'conflicting_receipt',did);
 end if;
 if exists(select 1 from private.email_provider_receipts where topic_arn=topic and message_id=event_id) then
  return private.hold_auth_email_feedback(queue,queue_message,hash,'conflicting_receipt',did);
 end if;
 if sent<a.started_at-interval '5 minutes' or sent>clock_timestamp()+interval '5 minutes'
 or occurred<sent-interval '5 minutes' or occurred>clock_timestamp()+interval '5 minutes' then
  return private.hold_auth_email_feedback(queue,queue_message,hash,'invalid_time');
 end if;
 perform pg_advisory_xact_lock(hashtextextended('ses-id:'||scope||':'||pid,0));
 if (a.provider_id is not null and a.provider_id<>pid)
 or (d.attempt_token=attempt and d.provider_id is not null and d.provider_id<>pid)
 or exists(select 1 from private.auth_email_attempts where provider_scope=scope and provider_id=pid and id<>attempt)
 or exists(select 1 from private.email_provider_attempts where provider_scope=scope and provider_id=pid) then
  return private.hold_auth_email_feedback(queue,queue_message,hash,'conflicting_provider_id',did);
 end if;
 update private.auth_email_attempts set provider_id=pid where id=attempt and provider_id is null;
 insert into private.auth_email_receipts(topic_arn,message_id,attempt_id,provider_id,event_type,occurred_at,bounce_type,digest)
 values(topic,event_id,attempt,pid,kind,occurred,bounce,hash);
 if kind='Complaint' or (kind='Bounce' and bounce='Permanent') then
  insert into private.email_suppressions(email,reason) values(recipient,case when kind='Complaint' then 'ses_complaint' else 'ses_hard_bounce' end)
  on conflict(email) do update set reason=case when private.email_suppressions.reason='ses_hard_bounce' and excluded.reason='ses_complaint' then excluded.reason else private.email_suppressions.reason end;
 end if;
 if a.response_outcome in('retryable','failed') then
  perform private.mark_auth_email_feedback_review(did);
 elsif d.attempt_token=attempt then
  select case when d.feedback_status='review' then 'review'
   when bool_or(event_type='Complaint') then 'complained' when bool_or(event_type='Bounce') then 'bounced'
   when bool_or(event_type in('Reject','Rendering Failure')) then 'rejected' when bool_or(event_type='Delivery') then 'delivered'
   when bool_or(event_type='DeliveryDelay') then 'delayed' else 'accepted' end,max(occurred_at)
  into feedback_state,stamp from private.auth_email_receipts where attempt_id=attempt;
  update private.auth_email_deliveries set status=case when feedback_state='review' then 'ambiguous' else 'accepted' end,
   provider_id=coalesce(provider_id,pid),feedback_status=feedback_state,feedback_at=stamp,ciphertext=null,binding_digest=null,
   error_code=case when feedback_state='review' then 'acceptance_uncertain' else null end,
   ops_closed_at=case when feedback_state in('bounced','complained','rejected','review') and d.feedback_status is distinct from feedback_state then null else ops_closed_at end where id=did;
  update private.auth_email_jobs set claim_token=null,lease_expires_at=null where id=j.id
   and not exists(select 1 from private.auth_email_deliveries where job_id=j.id and status='sending');
 end if;
 return 'applied';
end $$;
revoke all on function private.apply_auth_email_feedback(text,text,text,text,jsonb) from public,anon,authenticated,supabase_auth_admin;
grant execute on function private.apply_auth_email_feedback(text,text,text,text,jsonb) to pitchside_api;
revoke all on function private.mark_auth_email_feedback_review(uuid),private.hold_auth_email_feedback(text,text,text,text,uuid),private.bind_auth_email_response(uuid,uuid,text) from public,anon,authenticated,pitchside_api,supabase_auth_admin;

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
  if d.status not in('failed','ambiguous') and coalesce(d.feedback_status,'') not in('bounced','complained','rejected','review') then raise exception 'Only failed, uncertain or adverse-feedback delivery can be closed' using errcode='23514'; end if;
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

-- Identity and evidence are append-only; binding fields may move from null once.
create function private.guard_auth_email_attempt() returns trigger language plpgsql set search_path='' as $$
begin
 if (new.id,new.delivery_id,new.claim_token,new.provider_scope,new.recipient_digest,new.started_at)
 is distinct from(old.id,old.delivery_id,old.claim_token,old.provider_scope,old.recipient_digest,old.started_at)
 or (old.provider_id is not null and new.provider_id is distinct from old.provider_id)
 or (old.response_outcome is not null and new.response_outcome is distinct from old.response_outcome) then
 raise exception 'Auth attempt evidence is immutable'; end if;
 return new;
end $$;
create trigger auth_email_attempt_immutable before update on private.auth_email_attempts for each row execute function private.guard_auth_email_attempt();
create function private.guard_auth_email_receipt() returns trigger language plpgsql set search_path='' as $$
begin raise exception 'Auth feedback receipt is immutable'; end $$;
create trigger auth_email_receipt_immutable before update on private.auth_email_receipts for each row execute function private.guard_auth_email_receipt();
revoke all on function private.guard_auth_email_attempt(),private.guard_auth_email_receipt() from public,anon,authenticated,pitchside_api,supabase_auth_admin;
