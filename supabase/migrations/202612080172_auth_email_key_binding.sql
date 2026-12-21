-- Pin the local decryption key to the registered public key. A wrong key file
-- is a key preflight failure, not grounds to destroy valid queued ciphertext.
create or replace function private.claim_auth_email(p text,scope text,jid uuid default null) returns jsonb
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
 return jsonb_build_object('id',j.id,'user_id',j.user_id,'action',j.action,'key_id',j.key_id,'key_public_digest',(select encode(extensions.digest(k.public_key,'sha256'),'hex') from private.auth_email_keys k where k.id=j.key_id),'claim_token',token,'expires_at',j.expires_at,
 'deliveries',(select jsonb_agg(jsonb_build_object('id',d.id,'ordinal',d.ordinal,'attempt_token',d.attempt_token,'ciphertext',encode(d.ciphertext,'base64')) order by d.ordinal) from private.auth_email_deliveries d where d.job_id=j.id and d.status='sending'));
end $$;

