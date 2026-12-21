-- A committed change needs a separate security delivery to the former verified
-- mailbox. Never reconstruct that destination from mutable profile data.
create table private.email_change_notices (
 event_id uuid primary key references private.outbox(id) on delete cascade,
 user_id uuid not null references public.profiles(id),
 former_email text check(length(former_email) between 3 and 320),
 created_at timestamptz not null default clock_timestamp(),
 expires_at timestamptz not null default clock_timestamp()+interval '7 days',
 purged_at timestamptz,
 check(expires_at>created_at),
 check((former_email is null)=(purged_at is not null))
);
create index email_change_notice_expiry on private.email_change_notices(expires_at) where purged_at is null;
revoke all on private.email_change_notices from public,anon,authenticated;
grant select on private.email_change_notices to pitchside_api;

alter table private.deliveries add column delivery_role text not null default 'primary'
 check(delivery_role in('primary','former_email'));
alter table private.deliveries drop constraint deliveries_notification_id_channel_key;
alter table private.deliveries add constraint delivery_channel_role_unique unique(notification_id,channel,delivery_role);
alter table private.deliveries add constraint former_email_shape check (
 delivery_role='primary' or (channel='email' and notification_id is not null and user_id is not null and invitation_id is null)
);
create function private.guard_former_email_delivery() returns trigger
language plpgsql set search_path='' as $$
begin
 if tg_op='UPDATE' and new.delivery_role is distinct from old.delivery_role then
   raise exception 'Email delivery purpose cannot change';
 end if;
 if new.delivery_role='former_email' and not exists (
   select 1 from public.notifications n join private.outbox e on e.id=n.event_id
   join private.email_change_notices c on c.event_id=e.id
   where n.id=new.notification_id and n.user_id=new.user_id and c.user_id=new.user_id
     and e.event_type='auth.email_changed' and e.resource_type='profile' and e.resource_id=new.user_id
 ) then raise exception 'Former email delivery requires a matching identity notice'; end if;
 return new;
end $$;
create trigger former_email_delivery_guard before insert or update on private.deliveries
 for each row execute function private.guard_former_email_delivery();
revoke all on function private.guard_former_email_delivery() from public,anon,authenticated;

create or replace function private.handle_pitchside_email_change() returns trigger
language plpgsql security definer set search_path='' as $$
declare event_id uuid;
begin
 if new.deleted_at is not null then return new; end if;
 if lower(old.email) is distinct from lower(new.email)
   and exists(select 1 from public.profiles where id=new.id) then
   if new.email_confirmed_at is null or coalesce(trim(new.email),'')='' then
     raise exception 'A profile email change requires a verified email identity' using errcode='23514';
   end if;
   update public.profiles set email=lower(new.email) where id=new.id;
   delete from auth.sessions where user_id=new.id;
   insert into private.outbox(event_type,resource_type,resource_id,actor_id,recipient_ids)
     values('auth.email_changed','profile',new.id,null,array[new.id]) returning id into event_id;
   if old.email_confirmed_at is not null and coalesce(trim(old.email),'')<>'' then
     insert into private.email_change_notices(event_id,user_id,former_email)
       values(event_id,new.id,lower(old.email));
   end if;
   insert into private.audit(actor_id,event,resource_id,detail)
     values(null,'auth.email_changed',new.id,'{}');
 end if;
 return new;
end $$;

-- Keep non-address delivery outcomes, but remove the private destination and
-- correlated SMTP/SES evidence. Never reset an uncertain attempt for replay.
-- Receipt -> delivery -> attempt lock order matches the sender/feedback paths.
create function private.purge_email_change_addresses() returns integer
language plpgsql security definer set search_path='' as $$
declare c record; total integer:=0;
begin
 for c in select event_id from private.email_change_notices
   where expires_at<=clock_timestamp() and purged_at is null
   order by expires_at for update skip locked limit 100 loop
   perform d.id from private.deliveries d join public.notifications n on n.id=d.notification_id
     where n.event_id=c.event_id and d.delivery_role='former_email' order by d.id for update of d;
   delete from private.email_provider_attempts a using private.deliveries d,public.notifications n
     where a.delivery_id=d.id and d.notification_id=n.id and n.event_id=c.event_id and d.delivery_role='former_email';
   update private.deliveries d set smtp_recipient=null,smtp_message_id=null,smtp_content_hash=null,
     capture_id=null,reconciled_at=null,reconciled_by=null,email_attempt_token=null
     from public.notifications n where n.id=d.notification_id and n.event_id=c.event_id and d.delivery_role='former_email';
   update private.email_change_notices set former_email=null,purged_at=clock_timestamp() where event_id=c.event_id;
   total:=total+1;
 end loop;
 return total;
end $$;
revoke all on function private.purge_email_change_addresses() from public,anon,authenticated;
grant execute on function private.purge_email_change_addresses() to pitchside_api;
