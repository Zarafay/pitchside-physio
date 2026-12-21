-- Auth-role-only, transactionally committed encrypted email handoff.
create table private.auth_email_keys (
 id uuid primary key, public_key bytea not null check(octet_length(public_key) between 100 and 16384),
 created_at timestamptz not null default clock_timestamp()
);
create table private.auth_email_settings (
 singleton boolean primary key default true check(singleton),
 enabled boolean not null default false,
 key_id uuid not null references private.auth_email_keys(id),
 provider text not null check(provider in('mailpit','ses')),
 provider_scope text not null check(length(provider_scope) between 1 and 1024),
 ttl_seconds integer not null default 1800 check(ttl_seconds between 60 and 1800)
);
create table private.auth_email_jobs (
 id uuid primary key default gen_random_uuid(),
 user_id uuid not null,
 action text not null check(action in('signup','invite','magiclink','recovery','email_change','email','reauthentication')),
 request_digest bytea not null unique check(octet_length(request_digest)=32),
 key_id uuid not null references private.auth_email_keys(id),
 provider text not null check(provider in('mailpit','ses')),
 provider_scope text not null,
 created_at timestamptz not null default clock_timestamp(), expires_at timestamptz not null,
 next_attempt_at timestamptz not null default clock_timestamp(),
 claim_token uuid, lease_expires_at timestamptz,
 check(expires_at>created_at), check((claim_token is null)=(lease_expires_at is null))
);
create table private.auth_email_deliveries (
 id uuid primary key, job_id uuid not null references private.auth_email_jobs(id) on delete cascade,
 ordinal smallint not null check(ordinal between 0 and 1),
 ciphertext bytea check(octet_length(ciphertext) between 100 and 16384),
 status text not null default 'queued' check(status in('queued','sending','accepted','failed','ambiguous','expired','superseded')),
 attempts smallint not null default 0 check(attempts between 0 and 6),
 attempt_token uuid, send_started_at timestamptz,
 provider_id text check(length(provider_id) between 1 and 200),
 error_code text check(error_code in('capacity','preflight','invalid_payload','provider_rejected','acceptance_uncertain','expired','superseded')),
 unique(job_id,ordinal),
 check(status not in('queued','sending') or ciphertext is not null)
);
create index auth_email_due on private.auth_email_jobs(next_attempt_at,created_at,id);
create index auth_email_subject on private.auth_email_jobs(user_id,action,created_at);
revoke all on private.auth_email_keys,private.auth_email_settings,private.auth_email_jobs,private.auth_email_deliveries from public,anon,authenticated,pitchside_api,supabase_auth_admin;
grant select on private.auth_email_jobs,private.auth_email_deliveries to pitchside_api;

create function private.enqueue_auth_email(event jsonb) returns jsonb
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
 if uid is null or act is null or act not in('signup','invite','magiclink','recovery','email_change','email','reauthentication')
 or mail is null or length(mail)>320 or mail !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
 or jsonb_typeof(data)<>'object' or coalesce(data->>'site_url','')<>'http://localhost:3008' then raise exception 'Invalid Auth email handoff'; end if;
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
  if token is null or token !~ '^[0-9]{6}$'
  or (act<>'reauthentication' and (tokenhash is null or tokenhash !~ '^[A-Za-z0-9_-]{16,256}$')) then raise exception 'Invalid Auth email handoff'; end if;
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
 from private.auth_email_jobs j where j.id=d.job_id and j.user_id=uid and j.action=act and d.status in('queued','sending') and d.send_started_at is null;
 insert into private.auth_email_jobs(id,user_id,action,request_digest,key_id,provider,provider_scope,expires_at)
 values(jid,uid,act,fingerprint,cfg.key_id,cfg.provider,cfg.provider_scope,until_at);
 for item in select value from jsonb_array_elements(items) loop
  did:=gen_random_uuid();
  insert into private.auth_email_deliveries(id,job_id,ordinal,ciphertext)
  values(did,jid,n,extensions.pgp_pub_encrypt(jsonb_build_object('job_id',jid,'delivery_id',did,'user_id',uid,'action',act,'ordinal',n,'to',item->>'to','token',item->>'token','token_hash',coalesce(item->>'hash',''),'redirect_to',coalesce(data->>'redirect_to',''),'expires_at',until_at)::text,pub,'cipher-algo=aes256,compress-algo=0'));
  n:=n+1;
 end loop;
 return '{}'::jsonb;
end $$;
revoke all on function private.enqueue_auth_email(jsonb) from public,anon,authenticated,pitchside_api;
grant usage on schema private to supabase_auth_admin;
grant execute on function private.enqueue_auth_email(jsonb) to supabase_auth_admin;

create function private.maintain_auth_email() returns void language plpgsql security definer set search_path='' as $$
declare j private.auth_email_jobs%rowtype;
begin
 for j in select * from private.auth_email_jobs where (expires_at<=clock_timestamp() and exists(select 1 from private.auth_email_deliveries d where d.job_id=private.auth_email_jobs.id and (d.ciphertext is not null or d.status in('queued','sending')))) or lease_expires_at<=clock_timestamp() order by id for update skip locked limit 100 loop
  update private.auth_email_deliveries set
   status=case when status='sending' and send_started_at is not null then 'ambiguous' when j.expires_at<=clock_timestamp() then 'expired' when attempts>=6 then 'failed' else 'queued' end,
   error_code=case when status='sending' and send_started_at is not null then 'acceptance_uncertain' when j.expires_at<=clock_timestamp() then 'expired' else 'preflight' end,
   ciphertext=case when (status='sending' and send_started_at is not null) or j.expires_at<=clock_timestamp() or attempts>=6 then null else ciphertext end
   where job_id=j.id and status in('queued','sending');
  update private.auth_email_deliveries set ciphertext=null where job_id=j.id and j.expires_at<=clock_timestamp();
  update private.auth_email_jobs set claim_token=null,lease_expires_at=null,next_attempt_at=clock_timestamp()+interval '30 seconds' where id=j.id;
 end loop;
end $$;

create function private.claim_auth_email(p text,scope text,jid uuid default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare j private.auth_email_jobs%rowtype; token uuid:=gen_random_uuid();
begin
 select * into j from private.auth_email_jobs q where q.provider=p and q.provider_scope=scope
 and (jid is null or q.id=jid) and q.next_attempt_at<=clock_timestamp() and q.expires_at>clock_timestamp()
 and q.claim_token is null and exists(select 1 from private.auth_email_deliveries d where d.job_id=q.id and d.status='queued' and d.attempts<6)
 order by q.created_at,q.id for update skip locked limit 1;
 if not found then return null; end if;
 update private.auth_email_jobs set claim_token=token,lease_expires_at=clock_timestamp()+interval '60 seconds' where id=j.id;
 update private.auth_email_deliveries set status='sending',attempts=attempts+1,attempt_token=gen_random_uuid(),send_started_at=null,error_code=null
 where job_id=j.id and status='queued' and attempts<6;
 return jsonb_build_object('id',j.id,'user_id',j.user_id,'action',j.action,'key_id',j.key_id,'claim_token',token,'expires_at',j.expires_at,
 'deliveries',(select jsonb_agg(jsonb_build_object('id',d.id,'ordinal',d.ordinal,'attempt_token',d.attempt_token,'ciphertext',encode(d.ciphertext,'base64')) order by d.ordinal) from private.auth_email_deliveries d where d.job_id=j.id and d.status='sending'));
end $$;

create function private.start_auth_email(jid uuid,token uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare j private.auth_email_jobs%rowtype; d private.auth_email_deliveries%rowtype; decision jsonb; scope jsonb; now_at timestamptz;
begin
 select * into j from private.auth_email_jobs where id=jid for update;
 if not found or j.claim_token is distinct from token or j.claim_token is null or j.lease_expires_at<=clock_timestamp() or j.expires_at<=clock_timestamp() then return jsonb_build_object('outcome','invalid'); end if;
 if not exists(select 1 from private.auth_email_deliveries where job_id=jid and status='sending') or exists(select 1 from private.auth_email_deliveries where job_id=jid and status='sending' and send_started_at is not null) then return jsonb_build_object('outcome','invalid'); end if;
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

create function private.finish_auth_email(jid uuid,token uuid,did uuid,attempt uuid,result text,pid text default null) returns boolean
language plpgsql security definer set search_path='' as $$
declare j private.auth_email_jobs%rowtype; d private.auth_email_deliveries%rowtype; state text;
begin
 if result is null or result not in('accepted','retryable','failed','ambiguous','invalid_payload','preflight') then return false; end if;
 select * into j from private.auth_email_jobs where id=jid for update;
 if not found or j.claim_token is distinct from token or j.claim_token is null or j.lease_expires_at<=clock_timestamp() then return false; end if;
 select * into d from private.auth_email_deliveries where id=did and job_id=jid for update;
 if not found or d.attempt_token is distinct from attempt or d.status<>'sending' then return false; end if;
 if result in('accepted','retryable','ambiguous') and d.send_started_at is null then return false; end if;
 if result in('preflight','invalid_payload') and d.send_started_at is not null then return false; end if;
 if result='accepted' and (pid is null or pid!~'^[A-Za-z0-9_.@<>-]{1,200}$') then return false; end if;
 state:=case when result='accepted' then 'accepted' when result='ambiguous' then 'ambiguous' when result in('preflight','retryable') and d.attempts<6 and j.expires_at>clock_timestamp() then 'queued' else 'failed' end;
 update private.auth_email_deliveries set status=state,provider_id=case when result='accepted' then pid else null end,
 ciphertext=case when state='queued' then ciphertext else null end,
 error_code=case when result='accepted' then null when result='ambiguous' then 'acceptance_uncertain' when result='invalid_payload' then 'invalid_payload' when result='preflight' then 'preflight' else 'provider_rejected' end where id=did;
 if not exists(select 1 from private.auth_email_deliveries where job_id=jid and status='sending') then
  update private.auth_email_jobs set claim_token=null,lease_expires_at=null,next_attempt_at=clock_timestamp()+interval '15 seconds' where id=jid;
 end if;
 return true;
end $$;
revoke all on function private.maintain_auth_email(),private.claim_auth_email(text,text,uuid),private.start_auth_email(uuid,uuid),private.finish_auth_email(uuid,uuid,uuid,uuid,text,text) from public,anon,authenticated,supabase_auth_admin;
grant execute on function private.maintain_auth_email(),private.claim_auth_email(text,text,uuid),private.start_auth_email(uuid,uuid),private.finish_auth_email(uuid,uuid,uuid,uuid,text,text) to pitchside_api;
