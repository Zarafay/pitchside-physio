-- This opt-in applies to future catalog events only. Never claim pre-existing
-- local captures or deliveries owned by SES. No reader can edit sender policy.
create table private.smtp_notification_policy (
 singleton boolean primary key default true check (singleton),
 provider_scope text not null check(length(provider_scope) between 1 and 1024),
 enabled boolean not null default true,
 enabled_after timestamptz not null default clock_timestamp()
);
revoke all on private.smtp_notification_policy from public,anon,authenticated,pitchside_api,supabase_auth_admin;
alter table private.smtp_notification_policy enable row level security;

-- Route both profile notifications and the dedicated address-invitation path.
-- Fanout validates audience, category, preference and resource state first.
create function private.route_catalog_smtp() returns trigger
language plpgsql security definer set search_path='' as $$
declare sender text;
begin
 if new.channel <> 'email' or new.status <> 'queued' or new.email_provider is not null
   or new.email_queue_scope is not null then return new; end if;
 select p.provider_scope into sender
 from private.smtp_notification_policy p join private.outbox e
  on e.id=coalesce(new.invitation_event_id,
   (select n.event_id from public.notifications n where n.id=new.notification_id and n.user_id=new.user_id))
 where p.singleton and p.enabled and e.queue_scope is null and e.created_at>=p.enabled_after
 and e.event_type not in ('auth.verification_requested','auth.password_reset_requested','auth.email_change_requested');
 if found then new.email_provider:='smtp';new.email_provider_scope:=sender;end if;
 return new;
end $$;
revoke all on function private.route_catalog_smtp() from public,anon,authenticated,pitchside_api;
create trigger route_catalog_smtp before insert on private.deliveries
for each row execute function private.route_catalog_smtp();

-- Lock the owner policy up to the durable send boundary. The API independently
-- rechecks recipient access, invitation/closure receipts and suppression.
create function private.catalog_smtp_allowed(delivery uuid, claim uuid, sender text)
returns boolean language plpgsql security definer set search_path='' as $$
begin
 perform 1 from private.smtp_notification_policy p
 join private.deliveries d on d.id=delivery and d.claim_token=claim
 left join public.notifications n on n.id=d.notification_id and n.user_id=d.user_id
 join private.outbox e on e.id=coalesce(d.invitation_event_id,n.event_id)
 where p.singleton and p.enabled and p.provider_scope=sender and d.email_provider_scope=sender
  and d.email_provider='smtp' and d.channel='email' and d.status='sending'
  and d.email_queue_scope is null and e.queue_scope is null and e.created_at>=p.enabled_after
  and d.lease_expires_at>clock_timestamp() and d.smtp_started_at is null
  and e.event_type not in ('auth.verification_requested','auth.password_reset_requested','auth.email_change_requested')
 for share of p;
 return found;
end $$;
revoke all on function private.catalog_smtp_allowed(uuid,uuid,text) from public,anon,authenticated;
grant execute on function private.catalog_smtp_allowed(uuid,uuid,text) to pitchside_api;

-- Include secure address changes and reauthentication; both encrypted address
-- change deliveries still require matching live credentials at dispatch.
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
 -- Use the same sender scope for all supported identity codes.
 -- Serialize by account across all actions. Exact replays return above.
 if cfg.provider='mailpit' and act in ('signup','recovery','email_change','reauthentication') then
  select p.provider_scope into tokenhash from private.smtp_public_auth p
   where p.singleton and p.enabled and p.enabled_after<=clock_timestamp() for share;
  if found then
   perform pg_advisory_xact_lock(hashtextextended('public-auth-mail:'||uid::text,0));
   if exists(select 1 from private.auth_email_jobs j
       where j.user_id=uid and j.action in ('signup','recovery','email_change','reauthentication')
       and j.provider='smtp' and j.created_at>clock_timestamp()-interval '1 hour' offset 4)
   then raise exception 'Too many authentication email requests'; end if;
   cfg.provider:='smtp';cfg.provider_scope:=tokenhash;
  end if;
 end if;
 -- Other actions and projects without public routing retain explicit opt-ins.
 if cfg.provider='mailpit' then
  select r.provider_scope into tokenhash from private.smtp_auth_routes r
   where r.recipient=lower(mail) and r.enabled and act=any(r.actions) and r.enabled_after<=clock_timestamp();
  if tokenhash is not null and (act<>'email_change' or exists(
   select 1 from private.smtp_auth_routes r where r.recipient=lower(newmail) and r.enabled
   and act=any(r.actions) and r.provider_scope=tokenhash and r.enabled_after<=clock_timestamp())) then
    cfg.provider:='smtp';cfg.provider_scope:=tokenhash;
  end if;
 end if;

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
 if j.provider='smtp' then
  perform 1 from private.smtp_public_auth p where p.singleton and p.enabled
   and j.action in ('signup','recovery','email_change','reauthentication') and p.provider_scope=j.provider_scope
   and j.created_at>=p.enabled_after for share of p;
  if not found then
   perform r.recipient from private.smtp_auth_routes r where r.recipient=lower(address)
    and r.enabled and j.action=any(r.actions) and r.provider_scope=j.provider_scope
    and j.created_at>=r.enabled_after for share of r;
   if not found then return 'recipient_suppressed'; end if;
  end if;
 end if;
 if exists(select 1 from private.email_suppressions where lower(email)=lower(btrim(address))) then return 'recipient_suppressed'; end if;
 return null;
end $$;
