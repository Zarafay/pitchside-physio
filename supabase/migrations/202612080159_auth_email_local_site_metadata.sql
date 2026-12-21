-- Auth can supply its API URL as site metadata. Accept only the fixed local
-- application/Auth endpoints; mail rendering never interpolates this field.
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
 if nullif(data->>'site_url','') is not null and rtrim(data->>'site_url','/') not in('http://localhost:3008','http://localhost:55421','http://127.0.0.1:55421') then raise exception 'Invalid Auth email handoff: site'; end if;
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
