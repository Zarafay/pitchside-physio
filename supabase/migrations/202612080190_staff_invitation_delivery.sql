-- Invitation history is the immutable source of each delivery intent.
alter table private.deliveries add column staff_invitation_id uuid references private.staff_invitations on delete cascade;
alter table private.deliveries drop constraint delivery_destination_kind;
alter table private.deliveries add constraint delivery_destination_kind check(
 (notification_id is not null and user_id is not null and invitation_id is null and staff_invitation_id is null and invitation_event_id is null)
 or (notification_id is null and user_id is null and num_nonnulls(invitation_id,staff_invitation_id)=1 and invitation_event_id is not null and channel='email')
);
create function private.emit_staff_invitation_history() returns trigger
language plpgsql security definer set search_path='' as $$
declare i private.staff_invitations;
begin
 select * into strict i from private.staff_invitations where id=new.invitation_id;
 insert into private.outbox(event_type,resource_type,resource_id,actor_id,recipient_ids,metadata)
 values('staff.invitation_'||new.action,'staff_invitation_history',new.id,new.actor_id,
 array(select id from public.profiles where id=i.invitee_id or (is_admin and account_state='active' and verification_status<>'suspended') order by id),'{}');
 return new;
end $$;
revoke all on function private.emit_staff_invitation_history() from public,anon,authenticated,service_role,supabase_auth_admin,pitchside_api;
create trigger staff_invitation_event after insert on private.staff_invitation_history for each row execute function private.emit_staff_invitation_history();

-- Also used immediately before dispatch and by inbox/RLS visibility. A null viewer
-- represents only the address-bound email intent, never an authenticated inbox.
create function private.staff_invitation_notice_context(eid uuid,viewer uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare i private.staff_invitations; h private.staff_invitation_history; o private.outbox; target uuid; is_manager boolean:=false; pending boolean;
begin
 select * into o from private.outbox where id=eid and resource_type='staff_invitation_history';
 if not found then return null; end if;
 select * into h from private.staff_invitation_history where id=o.resource_id;
 if not found or o.event_type<>'staff.invitation_'||h.action or o.actor_id is distinct from h.actor_id or o.metadata<>'{}'::jsonb then return null; end if;
 select * into i from private.staff_invitations where id=h.invitation_id and revision=h.revision;
 if not found then return null; end if;
 pending:=h.action in('created','resent');
 if (pending and (i.status<>'pending' or i.expires_at<=clock_timestamp())) or (not pending and i.status<>h.action) then return null; end if;
 if pending and not exists(select 1 from public.profiles p join auth.users a on a.id=p.id where p.id=i.inviter_id and p.is_admin and p.account_state='active' and p.verification_status<>'suspended' and a.email_confirmed_at is not null) then return null; end if;
 if viewer is not null then
  select exists(select 1 from public.profiles p join auth.users a on a.id=p.id where p.id=viewer and p.is_admin and p.account_state='active' and p.verification_status<>'suspended' and a.email_confirmed_at is not null and viewer=any(o.recipient_ids)) into is_manager;
 end if;
 -- A bound invitation can never move to a new owner of its former address.
 if i.invitee_id is not null and not exists(select 1 from public.profiles p join auth.users a on a.id=p.id where p.id=i.invitee_id and lower(p.email)=i.email and lower(a.email)=i.email and p.account_state='active' and p.verification_status<>'suspended') then
  if not is_manager then return null; end if;
 else
  select p.id into target from public.profiles p join auth.users a on a.id=p.id where lower(p.email)=i.email and lower(a.email)=i.email and a.email_confirmed_at is not null and p.account_state='active' and p.verification_status<>'suspended' and (i.invitee_id is null or i.invitee_id=p.id);
 end if;
 if viewer is not null and not is_manager and (viewer is distinct from target or not(viewer=any(o.recipient_ids))) then return null; end if;
 return jsonb_build_object('email',i.email,'target_id',target,'staff_invitation_id',i.id,'is_manager',is_manager,'status',i.status,'expires_at',i.expires_at,'href',case when is_manager then '/admin?tab=staff_invitations' else '/staff-invitations' end);
end $$;
revoke all on function private.staff_invitation_notice_context(uuid,uuid) from public,anon,authenticated,service_role,supabase_auth_admin;
grant execute on function private.staff_invitation_notice_context(uuid,uuid) to pitchside_api;
do $$ declare definition text; begin
 definition:=pg_get_functiondef('public.can_read_notification(uuid)'::regprocedure);
 if position('when o.resource_type=''advert_order''' in definition)=0 then raise exception 'Notification visibility anchor missing'; end if;
 execute replace(definition,'when o.resource_type=''advert_order''','when o.resource_type=''staff_invitation_history'' then private.staff_invitation_notice_context(o.id,n.user_id) is not null when o.resource_type=''advert_order''');
end $$;

create function private.maintain_staff_invitations() returns integer
language plpgsql security definer set search_path='' as $$
declare i private.staff_invitations; target uuid; decision text; processed integer:=0;
begin
 for i in select s.* from private.staff_invitations s where s.status='pending' and (
 s.expires_at<=clock_timestamp() or not exists(select 1 from public.profiles p join auth.users a on a.id=p.id where p.id=s.inviter_id and p.is_admin and p.account_state='active' and p.verification_status<>'suspended' and a.email_confirmed_at is not null)
 or (s.invitee_id is null and exists(select 1 from public.profiles p join auth.users a on a.id=p.id where lower(p.email)=s.email and lower(a.email)=s.email and a.email_confirmed_at is not null and p.account_state='active' and p.verification_status<>'suspended')))
 order by s.expires_at,s.id limit 50 for update skip locked loop
  perform 1 from public.profiles where id in(i.inviter_id,i.invitee_id) order by id for update;
  decision:=null;
  if i.expires_at<=clock_timestamp() then decision:='expired';
  elsif not exists(select 1 from public.profiles p join auth.users a on a.id=p.id where p.id=i.inviter_id and p.is_admin and p.account_state='active' and p.verification_status<>'suspended' and a.email_confirmed_at is not null) then decision:='revoked'; end if;
  if decision is not null then
   update private.staff_invitations set status=decision,revision=revision+1,responded_at=clock_timestamp(),updated_at=clock_timestamp() where id=i.id returning * into i;
   insert into private.staff_invitation_history(invitation_id,revision,action,reason) values(i.id,i.revision,decision,'Automatic invitation lifecycle');
   insert into private.audit(event,resource_id,detail) values('staff.invitation_'||decision,i.id,jsonb_build_object('revision',i.revision));
  elsif i.invitee_id is null then
   select p.id into target from public.profiles p join auth.users a on a.id=p.id where lower(p.email)=i.email and lower(a.email)=i.email and a.email_confirmed_at is not null and p.account_state='active' and p.verification_status<>'suspended' for update of p;
   if target is not null then
    update private.staff_invitations set invitee_id=target where id=i.id;
    update private.outbox o set recipient_ids=array_append(o.recipient_ids,target),processed_at=null,fanout_after=null,attempts=attempts+1,fanout_updated_at=clock_timestamp()
    from private.staff_invitation_history h where h.id=o.resource_id and o.resource_type='staff_invitation_history' and h.invitation_id=i.id and h.revision=i.revision and not(target=any(o.recipient_ids));
   end if;
  end if;
  processed:=processed+1;
 end loop;
 return processed;
end $$;
revoke all on function private.maintain_staff_invitations() from public,anon,authenticated,service_role,supabase_auth_admin;
grant execute on function private.maintain_staff_invitations() to pitchside_api;
-- Persisted expired invitations can be resent; terminal decisions cannot.
do $$ declare definition text; begin
 definition:=pg_get_functiondef('private.respond_staff_invitation(uuid,uuid,uuid,integer,text,text)'::regprocedure);
 definition:=replace(definition,'if i.status<>''pending'' then','if i.status<>''pending'' and not(i.status=''expired'' and decision=''resent'') then');
 execute definition;
end $$;
