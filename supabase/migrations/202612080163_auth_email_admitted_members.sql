-- Return only the members still eligible at the committed send boundary.
-- A previously prepared member can have been invalidated in the meantime.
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
 return jsonb_build_object('outcome','started','deliveries',(select jsonb_agg(jsonb_build_object('id',id,'attempt_token',attempt_token) order by ordinal) from private.auth_email_deliveries where job_id=jid and status='sending'));
end $$;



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
 update private.auth_email_deliveries d set status='superseded',ciphertext=null,binding_digest=null,error_code='superseded'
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


create or replace function private.maintain_auth_email() returns void language plpgsql security definer set search_path='' as $$
declare j private.auth_email_jobs%rowtype;
begin
 for j in select * from private.auth_email_jobs where (expires_at<=clock_timestamp() and exists(select 1 from private.auth_email_deliveries d where d.job_id=private.auth_email_jobs.id and (d.ciphertext is not null or d.status in('queued','sending')))) or lease_expires_at<=clock_timestamp() order by id for update skip locked limit 100 loop
  update private.auth_email_deliveries set
   status=case when status='sending' and send_started_at is not null then 'ambiguous' when j.expires_at<=clock_timestamp() then 'expired' when attempts>=6 then 'failed' else 'queued' end,
   error_code=case when status='sending' and send_started_at is not null then 'acceptance_uncertain' when j.expires_at<=clock_timestamp() then 'expired' else 'preflight' end,
   binding_digest=case when (status='sending' and send_started_at is not null) or j.expires_at<=clock_timestamp() or attempts>=6 then null else binding_digest end,
   ciphertext=case when (status='sending' and send_started_at is not null) or j.expires_at<=clock_timestamp() or attempts>=6 then null else ciphertext end
   where job_id=j.id and status in('queued','sending');
  update private.auth_email_deliveries set ciphertext=null,binding_digest=null where job_id=j.id and j.expires_at<=clock_timestamp();
  update private.auth_email_jobs set claim_token=null,lease_expires_at=null,next_attempt_at=clock_timestamp()+interval '30 seconds' where id=j.id;
 end loop;
end $$;

