-- Credential eligibility is checked under the same parent lock as the send
-- boundary. Deferred Auth/profile triggers invalidate pending mail before the
-- account-change transaction commits, without taking Auth/profile row locks
-- from the sender or reversing Auth's existing row-lock order.
alter table private.auth_email_deliveries add column binding_digest bytea check(binding_digest is null or octet_length(binding_digest)=32);
alter table private.auth_email_deliveries add column invalidated_at timestamptz;
alter table private.auth_email_deliveries add column invalidated_reason text check(invalidated_reason in('account_unavailable','credential_changed'));
alter table private.auth_email_deliveries add constraint auth_email_invalidation_pair check((invalidated_at is null)=(invalidated_reason is null));
alter table private.auth_email_deliveries drop constraint auth_email_deliveries_status_check;
alter table private.auth_email_deliveries add constraint auth_email_deliveries_status_check check(status in('queued','sending','accepted','failed','ambiguous','expired','superseded','suppressed'));
alter table private.auth_email_deliveries drop constraint auth_email_deliveries_error_code_check;
alter table private.auth_email_deliveries add constraint auth_email_deliveries_error_code_check check(error_code in('capacity','preflight','invalid_payload','provider_rejected','acceptance_uncertain','expired','superseded','account_unavailable','credential_changed'));
alter table private.auth_email_deliveries drop constraint auth_email_deliveries_check;
-- Old pending payloads have no binding and cannot safely be migrated by guessing.
update private.auth_email_deliveries set status=case when status='sending' and send_started_at is not null then 'ambiguous' else 'suppressed' end,ciphertext=null,invalidated_at=clock_timestamp(),invalidated_reason='credential_changed',error_code=case when status='sending' and send_started_at is not null then 'acceptance_uncertain' else 'credential_changed' end where status in('queued','sending');
update private.auth_email_jobs j set claim_token=null,lease_expires_at=null where not exists(select 1 from private.auth_email_deliveries d where d.job_id=j.id and d.status='sending');
alter table private.auth_email_deliveries add constraint auth_email_unsent_payload check((status<>'queued' and (status<>'sending' or send_started_at is not null)) or (ciphertext is not null and binding_digest is not null));

create function private.auth_email_block_reason(j private.auth_email_jobs,d private.auth_email_deliveries) returns text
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
 return null;
end $$;

create function private.reconcile_auth_email_job(jid uuid,forced_reason text default null) returns void
language plpgsql security definer set search_path='' as $$
declare j private.auth_email_jobs%rowtype; d private.auth_email_deliveries%rowtype; reason text;
begin
 if forced_reason is not null and forced_reason not in('account_unavailable','credential_changed') then raise exception 'Invalid Auth invalidation reason'; end if;
 select * into j from private.auth_email_jobs where id=jid for update;
 if not found then return; end if;
 for d in select * from private.auth_email_deliveries where job_id=jid and status in('queued','sending') order by ordinal for update loop
  reason:=coalesce(forced_reason,private.auth_email_block_reason(j,d));
  if reason is not null then
   update private.auth_email_deliveries set invalidated_at=coalesce(invalidated_at,clock_timestamp()),invalidated_reason=coalesce(invalidated_reason,reason),ciphertext=null,binding_digest=null,
    status=case when d.status='sending' and d.send_started_at is not null then 'sending' else 'suppressed' end,error_code=reason where id=d.id;
  end if;
 end loop;
 if not exists(select 1 from private.auth_email_deliveries where job_id=jid and status='sending') then
  update private.auth_email_jobs set claim_token=null,lease_expires_at=null where id=jid;
 end if;
end $$;

create function private.invalidate_auth_email_subject() returns trigger
language plpgsql security definer set search_path='' as $$
declare uid uuid; forced text; jid uuid;
begin
 uid:=case when TG_OP='DELETE' then old.id else new.id end;
 if TG_TABLE_SCHEMA='auth' then
  if TG_OP='DELETE' then forced:='account_unavailable';
  elsif row(old.email,old.email_confirmed_at,old.confirmation_token,old.recovery_token,old.email_change,old.email_change_token_current,old.email_change_token_new,old.reauthentication_token,old.encrypted_password,old.banned_until,old.deleted_at)
    is not distinct from row(new.email,new.email_confirmed_at,new.confirmation_token,new.recovery_token,new.email_change,new.email_change_token_current,new.email_change_token_new,new.reauthentication_token,new.encrypted_password,new.banned_until,new.deleted_at) then return null;
  elsif old.encrypted_password is distinct from new.encrypted_password and coalesce(old.encrypted_password,'')<>'' then forced:='credential_changed'; end if;
 else
  if TG_OP='DELETE' then forced:='account_unavailable';
  elsif row(old.account_state,old.verification_status) is not distinct from row(new.account_state,new.verification_status) then return null; end if;
 end if;
 for jid in select j.id from private.auth_email_jobs j where j.user_id=uid and exists(select 1 from private.auth_email_deliveries d where d.job_id=j.id and d.status in('queued','sending')) order by j.id loop
  perform private.reconcile_auth_email_job(jid,forced);
 end loop;
 return null;
end $$;
create constraint trigger pitchside_auth_email_user_state after update or delete on auth.users deferrable initially deferred for each row execute function private.invalidate_auth_email_subject();
create constraint trigger pitchside_auth_email_profile_state after update or delete on public.profiles deferrable initially deferred for each row execute function private.invalidate_auth_email_subject();
revoke all on function private.auth_email_block_reason(private.auth_email_jobs,private.auth_email_deliveries),private.reconcile_auth_email_job(uuid,text),private.invalidate_auth_email_subject() from public,anon,authenticated,pitchside_api,supabase_auth_admin;

create or replace function private.enqueue_auth_email(event jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare cfg private.auth_email_settings%rowtype; pub bytea; uid uuid; act text; mail text; newmail text;
 data jsonb; items jsonb; item jsonb; token text; tokenhash text; normalized jsonb;
 jid uuid:=gen_random_uuid(); did uuid; fingerprint bytea; until_at timestamptz; existing uuid; n integer:=0;
begin
 if jsonb_typeof(event)<>'object' or octet_length(event::text)>20480 then raise exception 'Invalid Auth email handoff'; end if;
 select * into cfg from private.auth_email_settings where singleton and enabled;
 if not found then raise exception 'Auth email handoff unavailable'; end if;
 select public_key into pub from private.auth_email_keys where id=cfg.key_id;
 uid:=(event#>>'{user,id}')::uuid; act:=event#>>'{email_data,email_action_type}';
 mail:=event#>>'{user,email}'; newmail:=event#>>'{user,new_email}'; data:=event->'email_data';
 if uid is null then raise exception 'Invalid Auth email handoff: subject'; end if;
 if act is null or act not in('signup','invite','magiclink','recovery','email_change','email','reauthentication') then raise exception 'Invalid Auth email handoff: action'; end if;
 if mail is null or length(mail)>320 or mail !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' then raise exception 'Invalid Auth email handoff: recipient'; end if;
 if jsonb_typeof(data)<>'object' then raise exception 'Invalid Auth email handoff: payload'; end if;
 if act='email_change' then
  if newmail is null or length(newmail)>320 or newmail !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' or lower(mail)=lower(newmail) then raise exception 'Invalid Auth email handoff'; end if;
  -- Supabase's historical hash suffixes are reversed. Both addresses are required
  -- by this project's secure-email-change configuration.
  items:=jsonb_build_array(jsonb_build_object('to',mail,'token',data->>'token','hash',data->>'token_hash_new'),jsonb_build_object('to',newmail,'token',data->>'token_new','hash',data->>'token_hash'));
 else
  items:=jsonb_build_array(jsonb_build_object('to',mail,'token',data->>'token','hash',data->>'token_hash'));
 end if;
 for item in select value from jsonb_array_elements(items) loop
  token:=item->>'token';tokenhash:=item->>'hash';
  if token is null or token !~ '^[0-9]{6}$' then raise exception 'Invalid Auth email handoff: token shape'; end if;
  if act<>'reauthentication' and (tokenhash is null or length(tokenhash) not between 16 and 256 or tokenhash !~ '^[A-Za-z0-9_-]+$') then raise exception 'Invalid Auth email handoff: token hash shape'; end if;
 end loop;
 normalized:=jsonb_build_object('user_id',uid,'action',act,'items',items,'redirect_to',coalesce(data->>'redirect_to',''));
 -- Only a private digest is retained for exact replay detection; no raw code,
 -- token hash, address or message body is stored outside the ciphertext.
 fingerprint:=extensions.digest(normalized::text,'sha256');
 perform pg_advisory_xact_lock(hashtextextended('auth-email:'||uid::text||':'||act,0));
 select id into existing from private.auth_email_jobs where request_digest=fingerprint;
 if found then return '{}'::jsonb; end if;
 until_at:=clock_timestamp()+make_interval(secs=>cfg.ttl_seconds);
 -- A newer code supersedes only mail that has not reached a send boundary.
 perform j.id from private.auth_email_jobs j where j.user_id=uid and j.action=act order by j.id for update;
 update private.auth_email_deliveries d set status='superseded',ciphertext=null,error_code='superseded'
 from private.auth_email_jobs j where j.id=d.job_id and j.user_id=uid and j.action=act and (d.status='queued' or (d.status='sending' and d.send_started_at is null));
 insert into private.auth_email_jobs(id,user_id,action,request_digest,key_id,provider,provider_scope,expires_at)
 values(jid,uid,act,fingerprint,cfg.key_id,cfg.provider,cfg.provider_scope,until_at);
 for item in select value from jsonb_array_elements(items) loop
  did:=gen_random_uuid();
  insert into private.auth_email_deliveries(id,job_id,ordinal,binding_digest,ciphertext)
  values(did,jid,n,extensions.digest(jsonb_build_array(lower(item->>'to'),case when act='reauthentication' and coalesce(item->>'hash','')='' then encode(extensions.digest((item->>'to')||(item->>'token'),'sha224'),'hex') else item->>'hash' end)::text,'sha256'),extensions.pgp_pub_encrypt(jsonb_build_object('job_id',jid,'delivery_id',did,'user_id',uid,'action',act,'ordinal',n,'to',item->>'to','token',item->>'token','token_hash',coalesce(item->>'hash',''),'redirect_to',coalesce(data->>'redirect_to',''),'expires_at',until_at)::text,pub,'cipher-algo=aes256,compress-algo=0'));
  n:=n+1;
 end loop;
 return '{}'::jsonb;
end $$;

create or replace function private.start_auth_email(jid uuid,token uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare j private.auth_email_jobs%rowtype; d private.auth_email_deliveries%rowtype; decision jsonb; scope jsonb; now_at timestamptz;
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
 if j.expires_at<=clock_timestamp() or j.lease_expires_at<=clock_timestamp() then raise exception 'Auth email claim expired' using errcode='40001'; end if;
 return jsonb_build_object('outcome','started');
end $$;


create or replace function private.finish_auth_email(jid uuid,token uuid,did uuid,attempt uuid,result text,pid text default null) returns boolean
language plpgsql security definer set search_path='' as $$
declare j private.auth_email_jobs%rowtype; d private.auth_email_deliveries%rowtype; state text;
begin
 if result is null or result not in('accepted','retryable','failed','ambiguous','invalid_payload','preflight') then return false; end if;
 select * into j from private.auth_email_jobs where id=jid for update;
 if not found or j.claim_token is distinct from token or j.claim_token is null or j.lease_expires_at<=clock_timestamp() then return false; end if;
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
