-- Explicitly recheck closure state at the mutation boundary.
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
   and not exists(select 1 from private.active_auth_session(current_sid,uid) where aal='aal2' and factor_status='verified') then
   raise exception 'Authenticator verification required' using errcode='42501';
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
