-- Full administrators can use a current password login. Delegated staff
-- still need an owned verified factor and an elevated Auth session. Never
-- change Auth assurance levels, factors, permissions or direct client RLS.
-- The caller must additionally check the role/department for the operation.
create function private.workspace_session(sid uuid, uid uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select exists (
    select 1 from auth.sessions s
    join auth.users u on u.id=s.user_id
    join public.profiles p on p.id=u.id
    left join auth.mfa_factors f on f.id=s.factor_id and f.user_id=u.id
    where s.id=sid and u.id=uid and u.email_confirmed_at is not null
      and (s.not_after is null or s.not_after>clock_timestamp())
      and (u.banned_until is null or u.banned_until<=clock_timestamp())
      and p.account_state='active' and p.verification_status<>'suspended'
      and (
        (p.is_admin and s.aal='aal1' and exists (
          select 1 from auth.mfa_amr_claims a
          where a.session_id=s.id and a.authentication_method='password'
        ))
        or (s.aal='aal2' and f.status='verified' and (p.is_admin or exists (
          select 1 from private.staff_access a
          where a.user_id=p.id and cardinality(a.permissions)>0
        )))
      )
  );
$$;
revoke all on function private.workspace_session(uuid,uuid)
  from public, anon, authenticated, service_role, supabase_auth_admin;
grant execute on function private.workspace_session(uuid,uuid) to pitchside_api;

-- Replace the current function bodies in place, preserving grants, locks,
-- audit receipts and transaction-specific permission and state checks.

create or replace function private.change_staff_access(target uuid, actor uuid, session_id uuid, expected_revision integer, requested_permissions text[], change_reason text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare current_revision integer; prior_permissions text[]; receipt uuid; next_revision integer;
begin
 perform 1 from public.profiles where id in(target,actor) order by id for update;
 if not exists(select 1 from public.profiles where id=actor and is_admin)
    or not private.workspace_session(session_id,actor) then
 raise exception 'Current administrator session required' using errcode='42501'; end if;
 if target=actor or not exists(select 1 from public.profiles where id=target and account_state='active' and verification_status<>'suspended' and not is_admin) then
 raise exception 'Choose an active non-administrator account' using errcode='23514'; end if;
 if requested_permissions is null or not(requested_permissions <@ array['support','verification','finance']::text[]) or cardinality(requested_permissions)>3 or array_position(requested_permissions,null) is not null then
 raise exception 'Unsupported staff permissions' using errcode='23514'; end if;
 if cardinality(requested_permissions)<>(select count(distinct p) from unnest(requested_permissions) p) then raise exception 'Duplicate staff permissions' using errcode='23514'; end if;
 requested_permissions:=array(select p from unnest(requested_permissions) p order by p);
 if (cardinality(requested_permissions)=0)<>(change_reason='access_removed') then raise exception 'Access-change reason does not match permissions' using errcode='23514'; end if;
 if change_reason not in('role_assignment','role_change','access_removed') or change_reason is null then
 raise exception 'A valid access-change reason is required' using errcode='23514'; end if;
 select revision,permissions into current_revision,prior_permissions from private.staff_access where user_id=target for update;
 if coalesce(current_revision,0)<>expected_revision then raise exception 'Staff access changed; refresh before saving' using errcode='40001'; end if;
 if coalesce(prior_permissions,'{}')=requested_permissions then raise exception 'Staff access is unchanged' using errcode='23514'; end if;
 next_revision:=coalesce(current_revision,0)+1;
 insert into private.staff_access(user_id,permissions,revision) values(target,requested_permissions,next_revision)
 on conflict(user_id) do update set permissions=excluded.permissions,revision=excluded.revision,updated_at=clock_timestamp();
 insert into private.staff_access_changes(user_id,actor_id,revision,permissions,reason)
 values(target,actor,next_revision,requested_permissions,change_reason) returning id into receipt;
 insert into private.outbox(event_type,resource_type,resource_id,actor_id,recipient_ids,metadata)
 values('staff.access_changed','staff_access_change',receipt,actor,
 array(select distinct id from public.profiles where id=target or(is_admin and account_state='active' and verification_status<>'suspended')),
 jsonb_build_object('revision',next_revision));
 insert into private.audit(actor_id,event,resource_id,detail) values(actor,'staff.access_changed',target,jsonb_build_object('revision',next_revision,'reason',change_reason,'receipt_id',receipt));
 return jsonb_build_object('user_id',target,'permissions',requested_permissions,'revision',next_revision);
end $$;

create or replace function private.guard_advert_creation_reconciliation() returns trigger language plpgsql set search_path='' as $$
begin
 if tg_op='UPDATE' then raise exception 'Advert creation evidence is immutable' using errcode='42501'; end if;
 if not exists(select 1 from private.advert_payment_orders a where a.id=new.order_id and a.platform_id=new.platform_id and a.provider_object_id=new.object_id and a.create_started_at is not null
 and new.event_created between floor(extract(epoch from a.create_started_at))-300 and floor(extract(epoch from a.create_started_at))+23*3600+300) then
 raise exception 'Advert creation evidence does not match the original instruction' using errcode='23514'; end if;
 perform 1 from public.profiles where id=new.actor_id for share;
 if not private.has_staff_permission(new.actor_id,'finance') or not private.workspace_session(new.auth_session_id,new.actor_id) then
 raise exception 'Current finance verification is required' using errcode='42501'; end if;
 return new;
end $$;

create or replace function private.guard_advert_review_resolution() returns trigger language plpgsql set search_path='' as $$
begin
 if tg_op='UPDATE' then raise exception 'Advert review resolution is immutable' using errcode='42501'; end if;
 if not exists(select 1 from private.advert_payment_orders a join private.advert_provider_events e on e.id=new.event_id
 where a.id=new.order_id and a.platform_id=new.platform_id and a.provider_object_id=new.object_id
 and e.order_id=a.id and e.job_id=a.job_id and e.platform_id=a.platform_id and e.object_id=a.provider_object_id
 and a.review_version>new.prior_version and a.status=new.outcome) then
 raise exception 'Advert resolution binding mismatch' using errcode='23514'; end if;
 perform 1 from public.profiles where id=new.actor_id for share;
 if not private.has_staff_permission(new.actor_id,'finance') or not private.workspace_session(new.auth_session_id,new.actor_id) then
 raise exception 'Current finance verification is required' using errcode='42501'; end if;
 return new;
end $$;

create or replace function private.guard_advert_refund_attempt() returns trigger language plpgsql set search_path='' as $$
declare e private.advert_refund_executions;
begin
 select * into e from private.advert_refund_executions where instruction_id=new.instruction_id;
 perform 1 from public.profiles where id=new.actor_id for share;
 if e.claim_token is distinct from new.id or e.lease_until<=clock_timestamp()
  or not private.has_staff_permission(new.actor_id,'finance') or not private.workspace_session(new.auth_session_id,new.actor_id)
  or (new.operation='create' and (e.provider_refund_id is not null or e.first_started_at<=clock_timestamp()-interval '23 hours'))
  or (new.operation='retrieve' and e.provider_refund_id is null)
 then raise exception 'Current finance authority and refund claim required' using errcode='42501'; end if;
 return new;
end $$;

create or replace function private.guard_advert_refund_instruction() returns trigger language plpgsql set search_path='' as $$
declare a private.advert_payment_orders; p public.payments; remaining integer; actor uuid; session_id uuid;
begin
 select * into a from private.advert_payment_orders where id=new.order_id for update;
 if tg_op='INSERT' then
  select * into p from public.payments where id=a.paid_ledger_id;
  if a.captured_at is null or a.provider_object_id is null or p.id is null
   or (new.job_id,new.payer_id,new.capture_ledger_id,new.platform_id,new.object_id,new.currency)
      is distinct from (a.job_id,a.payer_id,a.paid_ledger_id,a.platform_id,a.provider_object_id,a.currency)
   or (p.job_id,p.payer_id,p.amount,p.kind,p.status,p.provider)
      is distinct from (a.job_id,a.payer_id,a.amount,'advert'::text,'paid'::text,'stripe_test'::text)
   or p.booking_id is not null or new.status<>'queued' or new.revision<>1 then
   raise exception 'Verified advert capture is required' using errcode='23514';
  end if;
  select a.amount-private.advert_refund_consumed(a.id) into remaining;
  if new.expected_remaining<>remaining or new.amount>remaining then
   raise exception 'Advert refundable amount changed' using errcode='23514';
  end if;
  actor:=new.actor_id;session_id:=new.auth_session_id;
 else
  if (new.id,new.order_id,new.job_id,new.payer_id,new.capture_ledger_id,new.platform_id,new.object_id,new.amount,new.currency,new.expected_remaining,new.reason,new.actor_id,new.auth_session_id,new.created_at)
   is distinct from (old.id,old.order_id,old.job_id,old.payer_id,old.capture_ledger_id,old.platform_id,old.object_id,old.amount,old.currency,old.expected_remaining,old.reason,old.actor_id,old.auth_session_id,old.created_at)
   or old.status<>'queued' or new.status<>'cancelled' or new.revision<>old.revision+1 then
   raise exception 'Advert refund decision is immutable' using errcode='42501';
  end if;
  actor:=new.cancelled_by;session_id:=new.cancel_session_id;
 end if;
 perform 1 from public.profiles where id=actor for share;
 if not private.has_staff_permission(actor,'finance') or not private.workspace_session(session_id,actor) then raise exception 'Current finance session required' using errcode='42501'; end if;
 return new;
end $$;

create or replace function private.guard_advert_refund_review() returns trigger language plpgsql set search_path='' as $$
declare r private.advert_refund_instructions; x private.advert_refund_executions; e private.advert_refund_events; observed jsonb; originals jsonb; n integer;
begin
 if tg_op<>'INSERT' then raise exception 'Refund review receipt is immutable' using errcode='42501'; end if;
 select * into r from private.advert_refund_instructions where id=new.instruction_id;
 select * into e from private.advert_refund_events where id=new.event_id;
 perform id from private.advert_refund_events where platform_id=r.platform_id and (instruction_id=r.id or object_id=e.object_id) order by id for update;
 perform id from private.advert_payment_orders where id=r.order_id for update;
 select * into r from private.advert_refund_instructions where id=new.instruction_id for update;
 select * into x from private.advert_refund_executions where instruction_id=r.id for update;
 perform 1 from public.profiles where id=new.actor_id for share;
 if not private.has_staff_permission(new.actor_id,'finance') or not private.workspace_session(new.auth_session_id,new.actor_id) then
  raise exception 'Current finance verification required' using errcode='42501'; end if;
 if r.id is null or x.instruction_id is null or r.order_id is distinct from new.order_id or r.status<>'queued' or x.revision<>new.prior_revision
  or (x.claim_token is not null and x.lease_until>clock_timestamp()) then raise exception 'Refund execution changed' using errcode='23514'; end if;
 if e.id is null or e.status='ignored' or (e.platform_id,e.intent_id,e.instruction_id,e.order_id)
   is distinct from(r.platform_id,r.object_id,r.id,r.order_id)
  or e.payload is distinct from new.provider_payload or e.payload->>'object'<>'refund'
  or e.payload->>'id' is distinct from e.object_id
  or (e.payload->>'amount')::integer is distinct from r.amount or e.payload->>'currency' is distinct from r.currency
  or e.payload->>'payment_intent' is distinct from r.object_id
  or e.payload->'metadata'->>'advert_refund_instruction_id' is distinct from r.id::text
  or e.payload->'metadata'->>'advert_order_id' is distinct from r.order_id::text
  or e.payload->>'status' is distinct from new.outcome
  or (e.payload->>'created')::bigint is null or (e.payload->>'created')::bigint<extract(epoch from x.first_started_at)-300
  or (e.payload->>'created')::bigint>extract(epoch from clock_timestamp())+300
  or (x.provider_refund_id is not null and x.provider_refund_id<>e.object_id)
  or (x.ledger_id is not null and new.outcome<>'succeeded')
  or (x.status in('succeeded','failed','canceled') and x.status<>new.outcome)
 then raise exception 'Refund review identity or outcome mismatch' using errcode='23514'; end if;
 if x.provider_refund_id is null and (e.event_type<>'refund.created' or e.request_id is null or e.idempotency_key is distinct from 'pitchside:advert-refund:'||r.id::text
  or e.event_created<extract(epoch from x.first_started_at)-300 or e.event_created>extract(epoch from x.first_started_at)+23*3600+300
  or (e.payload->>'created')::bigint>extract(epoch from x.first_started_at)+23*3600+300)
 then raise exception 'Original refund creation proof required' using errcode='23514'; end if;
 if exists(select 1 from private.advert_refund_events v where v.platform_id=r.platform_id and (v.instruction_id=r.id or v.object_id=e.object_id) and (
  (v.object_id,v.intent_id,v.instruction_id,v.order_id) is distinct from(e.object_id,r.object_id,r.id,r.order_id)
  or v.payload->>'id' is distinct from e.object_id or v.payload->>'payment_intent' is distinct from r.object_id
  or (v.payload->>'amount')::integer is distinct from r.amount or v.payload->>'currency' is distinct from r.currency
  or v.payload->'metadata'->>'advert_refund_instruction_id' is distinct from r.id::text
  or v.payload->'metadata'->>'advert_order_id' is distinct from r.order_id::text
  or v.payload->>'status' is null or v.payload->>'status' not in('pending','requires_action','succeeded','failed','canceled')
  or (v.payload->>'created')::bigint is distinct from (e.payload->>'created')::bigint
  or v.event_created>e.event_created or v.event_created<extract(epoch from x.first_started_at)-300
  or v.event_created>extract(epoch from clock_timestamp())+300
  or (v.event_type='refund.failed' and v.payload->>'status'<>'failed')))
 then raise exception 'Conflicting or newer refund evidence remains' using errcode='23514'; end if;
 select count(*)::integer,jsonb_agg(jsonb_build_object('id',v.id,'status',v.status,'error',v.error,'attempts',v.attempts,'observation_id',v.observation_id,'fingerprint',v.fingerprint) order by v.id),
 jsonb_agg(jsonb_build_object('id',v.id,'status',v.status,'error',v.error,'attempts',v.attempts,'observation_id',v.observation_id,'fingerprint',v.fingerprint,'processed_at',v.processed_at,'received_at',v.received_at) order by v.id)
 into n,observed,originals from private.advert_refund_events v where v.platform_id=r.platform_id and (v.instruction_id=r.id or v.object_id=e.object_id);
 if n>100 or n=0 or observed is distinct from new.reviewed_events or (x.status<>'review' and not exists(select 1 from jsonb_array_elements(observed) v where v->>'status'='review')) then
 raise exception 'Refund review snapshot changed or not held' using errcode='23514'; end if;
 new.original_events:=originals;
 new.original_execution:=jsonb_build_object('revision',x.revision,'status',x.status,'hold_reason',x.hold_reason,'provider_refund_id',x.provider_refund_id,'ledger_id',x.ledger_id,'claim_token',x.claim_token,'lease_until',x.lease_until);
 new.evidence_fingerprint:=encode(pg_catalog.sha256(convert_to(jsonb_build_object('event_fingerprint',e.fingerprint,'refund',new.provider_payload)::text,'UTF8')),'hex');
 new.transaction_id:=pg_current_xact_id()::text;
 new.created_at:=clock_timestamp();
 return new;
end $$;

create or replace function private.revoke_owner_session(uid uuid,current_sid uuid,target_sid uuid)
returns boolean language plpgsql security definer set search_path='' as $$
declare p public.profiles; s auth.sessions; removed uuid;
begin
 if current_sid=target_sid then raise exception 'Use sign out for your current session' using errcode='22023'; end if;
 perform pg_advisory_xact_lock(hashtextextended('owner-sessions:'||uid::text,0));
 select * into p from public.profiles where id=uid for share;
 if not found or p.account_state<>'active' or p.verification_status='suspended' then raise exception 'Account unavailable' using errcode='42501'; end if;
 select * into s from auth.sessions where id=current_sid and user_id=uid for update;
 if not found or (s.not_after is not null and s.not_after<=clock_timestamp())
   or not exists(select 1 from private.active_auth_session(current_sid,uid)) then
   raise exception 'Session no longer active' using errcode='42501';
 end if;
 if (p.is_admin or exists(select 1 from private.staff_access where user_id=uid and cardinality(permissions)>0))
   and not private.workspace_session(current_sid,uid) then
   raise exception 'Current workspace session required' using errcode='42501';
 end if;
 -- Ownership stays in the delete predicate. Unknown/already-ended/foreign
 -- identifiers are indistinguishable and never create a false receipt.
 delete from auth.sessions where id=target_sid and user_id=uid returning id into removed;
 if removed is null then return false; end if;
 insert into private.outbox(event_type,resource_type,resource_id,actor_id,recipient_ids)
 values('auth.session_revoked','profile',uid,uid,array[uid]);
 insert into private.audit(actor_id,event,resource_id,detail)
 values(uid,'auth.session_revoked',uid,'{}');
 return true;
end;
$$;

create or replace function private.review_auth_email(did uuid,actor uuid,sid uuid,rid uuid,operation text,expected integer,note text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare j private.auth_email_jobs; d private.auth_email_deliveries; prior private.auth_email_operations;
begin
 -- Actor profile first, like account closure. Recipient Auth/profile reads below
 -- acquire no row lock: deferred invalidation already serializes on the job.
 perform 1 from public.profiles where id=actor for share;
 if not exists(select 1 from public.profiles where id=actor and is_admin and account_state='active' and verification_status<>'suspended')
 or not private.workspace_session(sid,actor)
 or not exists(select 1 from auth.sessions where id=sid and user_id=actor and (not_after is null or not_after>clock_timestamp()))
 or not exists(select 1 from auth.users where id=actor and deleted_at is null and (banned_until is null or banned_until<=clock_timestamp())) then
  raise exception 'Current administrator session required' using errcode='42501';
 end if;
 if did is null or rid is null or operation is null or operation not in('expedite','close') or expected is null or expected<1
 or note is null or note<>btrim(note) or length(note) not between 10 and 1000 then
  raise exception 'Invalid Auth email review command' using errcode='22023';
 end if;
 perform pg_advisory_xact_lock(hashtextextended('auth-email-review:'||rid::text,0));
 if not private.workspace_session(sid,actor)
 or not exists(select 1 from auth.sessions where id=sid and user_id=actor and (not_after is null or not_after>clock_timestamp()))
 or not exists(select 1 from auth.users where id=actor and deleted_at is null and (banned_until is null or banned_until<=clock_timestamp()))
 then raise exception 'Current administrator session required' using errcode='42501'; end if;
 select * into prior from private.auth_email_operations where request_id=rid;
 if found then
  if (prior.delivery_id,prior.actor_id,prior.action,prior.prior_revision,prior.reason) is distinct from(did,actor,operation,expected,note) then
   raise exception 'Request reference already used for another review' using errcode='23514';
  end if;
  return jsonb_build_object('outcome',case when operation='close' then 'closed' else 'expedited' end,'replayed',true);
 end if;
 select q.* into j from private.auth_email_jobs q join private.auth_email_deliveries x on x.job_id=q.id where x.id=did for update of q;
 if not found then raise exception 'Auth email not found' using errcode='P0002'; end if;
 if not private.workspace_session(sid,actor)
 or not exists(select 1 from auth.sessions where id=sid and user_id=actor and (not_after is null or not_after>clock_timestamp()))
 or not exists(select 1 from auth.users where id=actor and deleted_at is null and (banned_until is null or banned_until<=clock_timestamp()))
 then raise exception 'Current administrator session required' using errcode='42501'; end if;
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

create or replace function private.create_staff_invitation(request_id uuid, actor uuid, sid uuid, invited_email text, requested text[], why text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare target uuid; target_version integer; existing private.staff_invitations; result private.staff_invitations;
begin
 invited_email:=lower(btrim(invited_email));
 if invited_email is null or length(invited_email)>254 or invited_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' or why is null or length(btrim(why)) not between 10 and 2000 or request_id is null then raise exception 'Invalid invitation details' using errcode='23514'; end if;
 if requested is null or cardinality(requested) not between 1 and 3 or not(requested <@ array['support','verification','finance']::text[]) or array_position(requested,null) is not null or cardinality(requested)<>(select count(distinct x) from unnest(requested) x) then raise exception 'Unsupported invitation permissions' using errcode='23514'; end if;
 requested:=array(select x from unnest(requested) x order by x);
 -- Serialize attempts for an email, including pending requests from other admins.
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('staff-invite:'||invited_email,0));
 select id into target from public.profiles where lower(email)=invited_email;
 perform 1 from public.profiles where id in(actor,target) order by id for update;
 if not exists(select 1 from public.profiles p join auth.users a on a.id=p.id where p.id=actor and p.is_admin and p.account_state='active' and p.verification_status<>'suspended' and a.email_confirmed_at is not null)
 or not private.workspace_session(sid,actor) then raise exception 'Current administrator session required' using errcode='42501'; end if;
 select * into existing from private.staff_invitations where id=request_id;
 if found then
  if existing.inviter_id<>actor or existing.email<>invited_email or existing.permissions<>requested or existing.reason<>btrim(why) then raise exception 'Invitation request changed' using errcode='40001'; end if;
  return to_jsonb(existing);
 end if;
 if target=actor or (target is not null and not exists(select 1 from public.profiles where id=target and not is_admin and account_state='active' and verification_status<>'suspended')) or exists(select 1 from private.staff_access where user_id=target and cardinality(permissions)>0) then raise exception 'Choose an active account without staff access' using errcode='23514'; end if;
 if exists(select 1 from private.staff_invitations where email=invited_email and status='pending') then raise exception 'A pending invitation already exists; revoke or resend it' using errcode='40001'; end if;
 select revision into target_version from private.staff_access where user_id=target;
 insert into private.staff_invitations(id,email,inviter_id,invitee_id,permissions,target_revision,reason) values(request_id,invited_email,actor,target,requested,coalesce(target_version,0),btrim(why)) returning * into result;
 insert into private.staff_invitation_history(invitation_id,revision,action,actor_id,reason) values(result.id,result.revision,'created',actor,btrim(why));
 insert into private.audit(actor_id,event,resource_id,detail) values(actor,'staff.invitation_created',result.id,jsonb_build_object('revision',result.revision,'permissions',requested));
 return to_jsonb(result);
end $$;

create or replace function private.respond_staff_invitation(iid uuid,actor uuid,sid uuid,expected integer,decision text,why text default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare i private.staff_invitations; current_version integer; current_permissions text[]; receipt uuid; next_version integer;
begin
 select * into i from private.staff_invitations where id=iid for update;
 if not found then raise exception 'Invitation not found' using errcode='P0002'; end if;
 perform 1 from public.profiles where id in(actor,i.inviter_id,i.invitee_id) order by id for update;
 if not exists(select 1 from private.active_auth_session(sid,actor)) or not exists(select 1 from public.profiles p join auth.users a on a.id=p.id where p.id=actor and p.account_state='active' and p.verification_status<>'suspended' and a.email_confirmed_at is not null) then raise exception 'Current verified account required' using errcode='42501'; end if;
 if decision in('resent','revoked') then
  if why is null or length(btrim(why)) not between 10 and 2000 then raise exception 'A reason is required' using errcode='23514'; end if;
  if not exists(select 1 from public.profiles where id=actor and is_admin) or not private.workspace_session(sid,actor) then raise exception 'Current administrator session required' using errcode='42501'; end if;
 elsif decision in('accepted','declined') then
  perform 1 from auth.users where id=actor for share;
  if not exists(select 1 from public.profiles p join auth.users a on a.id=p.id where p.id=actor and lower(p.email)=i.email and lower(a.email)=i.email and a.email_confirmed_at is not null and (i.invitee_id is null or i.invitee_id=actor)) then raise exception 'Invitation belongs to another account' using errcode='42501'; end if;
 else raise exception 'Invalid invitation action' using errcode='23514'; end if;
 if i.revision<>expected then raise exception 'Invitation changed' using errcode='40001'; end if;
 if i.status<>'pending' and not(i.status='expired' and decision='resent') then raise exception 'Invitation is no longer pending' using errcode='23514'; end if;
 if decision='resent' then
  if actor<>i.inviter_id then raise exception 'Only the original inviter can resend; revoke and create a new invitation instead' using errcode='42501'; end if;
  if i.updated_at>clock_timestamp()-interval '1 minute' then raise exception 'Wait before resending this invitation' using errcode='23514'; end if;
 end if;
 if decision in('accepted','resent') then
  if decision='accepted' and i.expires_at<=clock_timestamp() then raise exception 'Invitation expired' using errcode='23514'; end if;
  if not exists(select 1 from public.profiles p join auth.users a on a.id=p.id where p.id=i.inviter_id and p.is_admin and p.account_state='active' and p.verification_status<>'suspended' and a.email_confirmed_at is not null) then raise exception 'Inviter access is no longer active' using errcode='42501'; end if;
 end if;
 if decision='accepted' then
  if actor=i.inviter_id or exists(select 1 from public.profiles where id=actor and is_admin) then raise exception 'Account already has administrator access' using errcode='23514'; end if;
  select revision,permissions into current_version,current_permissions from private.staff_access where user_id=actor for update;
  if coalesce(current_version,0)<>i.target_revision or cardinality(coalesce(current_permissions,'{}'))>0 then raise exception 'Staff access changed after invitation; request a new invitation' using errcode='40001'; end if;
  next_version:=coalesce(current_version,0)+1;
  insert into private.staff_access(user_id,permissions,revision) values(actor,i.permissions,next_version) on conflict(user_id) do update set permissions=excluded.permissions,revision=excluded.revision,updated_at=clock_timestamp();
  insert into private.staff_access_changes(user_id,actor_id,revision,permissions,reason) values(actor,i.inviter_id,next_version,i.permissions,'role_assignment') returning id into receipt;
  insert into private.outbox(event_type,resource_type,resource_id,actor_id,recipient_ids,metadata) values('staff.access_changed','staff_access_change',receipt,i.inviter_id,array(select distinct id from public.profiles where id=actor or(is_admin and account_state='active' and verification_status<>'suspended')),jsonb_build_object('revision',next_version));
  insert into private.audit(actor_id,event,resource_id,detail) values(actor,'staff.access_changed',actor,jsonb_build_object('revision',next_version,'reason','role_assignment','receipt_id',receipt,'invitation_id',i.id));
 end if;
 update private.staff_invitations set status=case when decision='resent' then 'pending' else decision end,revision=revision+1,invitee_id=case when decision in('accepted','declined') then actor else invitee_id end,expires_at=case when decision='resent' then clock_timestamp()+interval '7 days' else expires_at end,responded_at=case when decision='resent' then null else clock_timestamp() end,updated_at=clock_timestamp() where id=i.id returning * into i;
 insert into private.staff_invitation_history(invitation_id,revision,action,actor_id,reason) values(i.id,i.revision,decision,actor,why);
 insert into private.audit(actor_id,event,resource_id,detail) values(actor,'staff.invitation_'||decision,i.id,jsonb_build_object('revision',i.revision));
 return to_jsonb(i);
end $$;
