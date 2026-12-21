-- Adding the first password to an existing passwordless account also revokes
-- pending credential mail. Initial Auth INSERTs are unaffected.
create or replace function private.invalidate_auth_email_subject() returns trigger
language plpgsql security definer set search_path='' as $$
declare uid uuid; forced text; jid uuid;
begin
 uid:=case when TG_OP='DELETE' then old.id else new.id end;
 if TG_TABLE_SCHEMA='auth' then
  if TG_OP='DELETE' then forced:='account_unavailable';
  elsif row(old.email,old.email_confirmed_at,old.confirmation_token,old.recovery_token,old.email_change,old.email_change_token_current,old.email_change_token_new,old.reauthentication_token,old.encrypted_password,old.banned_until,old.deleted_at)
    is not distinct from row(new.email,new.email_confirmed_at,new.confirmation_token,new.recovery_token,new.email_change,new.email_change_token_current,new.email_change_token_new,new.reauthentication_token,new.encrypted_password,new.banned_until,new.deleted_at) then return null;
  elsif old.encrypted_password is distinct from new.encrypted_password then forced:='credential_changed'; end if;
 else
  if TG_OP='DELETE' then forced:='account_unavailable';
  elsif row(old.account_state,old.verification_status) is not distinct from row(new.account_state,new.verification_status) then return null; end if;
 end if;
 for jid in select j.id from private.auth_email_jobs j where j.user_id=uid and exists(select 1 from private.auth_email_deliveries d where d.job_id=j.id and d.status in('queued','sending')) order by j.id loop
  perform private.reconcile_auth_email_job(jid,forced);
 end loop;
 return null;
end $$;
