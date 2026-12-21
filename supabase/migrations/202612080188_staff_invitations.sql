-- Department invitations are durable authorization proposals, not bearer tokens.
-- No administrator role is granted by this workflow.
create table private.staff_invitations (
 id uuid primary key, email text not null check(email=lower(btrim(email)) and length(email)<=254),
 inviter_id uuid not null references public.profiles,
 invitee_id uuid references public.profiles,
 permissions text[] not null check(cardinality(permissions) between 1 and 3 and permissions <@ array['support','verification','finance']::text[] and array_position(permissions,null) is null),
 target_revision integer not null default 0,
 revision integer not null default 1 check(revision>0),
 status text not null default 'pending' check(status in('pending','accepted','declined','revoked','expired')),
 reason text not null check(length(reason) between 10 and 2000),
 created_at timestamptz not null default clock_timestamp(),expires_at timestamptz not null default clock_timestamp()+interval '7 days',
 responded_at timestamptz,updated_at timestamptz not null default clock_timestamp()
);
create unique index staff_invitation_pending_email on private.staff_invitations(email) where status='pending';
create index staff_invitation_queue on private.staff_invitations(status,created_at desc,id);
create table private.staff_invitation_history (
 id uuid primary key default gen_random_uuid(),invitation_id uuid not null references private.staff_invitations,
 revision integer not null,action text not null check(action in('created','resent','accepted','declined','revoked','expired')),
 actor_id uuid references public.profiles,reason text,created_at timestamptz not null default clock_timestamp(),
 unique(invitation_id,revision)
);
revoke all on private.staff_invitations,private.staff_invitation_history from public,anon,authenticated,service_role,supabase_auth_admin,pitchside_api;
grant select on private.staff_invitations,private.staff_invitation_history to pitchside_api;

create function private.create_staff_invitation(request_id uuid, actor uuid, sid uuid, invited_email text, requested text[], why text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare target uuid; target_version integer; existing private.staff_invitations; result private.staff_invitations;
begin
 invited_email:=lower(btrim(invited_email));
 if invited_email is null or length(invited_email)>254 or invited_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' or why is null or length(btrim(why)) not between 10 and 2000 or request_id is null then raise exception 'Invalid invitation details' using errcode='23514'; end if;
 if requested is null or cardinality(requested) not between 1 and 3 or not(requested <@ array['support','verification','finance']::text[]) or array_position(requested,null) is not null or cardinality(requested)<>(select count(distinct x) from unnest(requested) x) then raise exception 'Unsupported invitation permissions' using errcode='23514'; end if;
 requested:=array(select x from unnest(requested) x order by x);
 -- Serialize attempts for an email, including pending requests from other admins.
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('staff-invite:'||invited_email,0));
 select id into target from public.profiles where lower(email)=invited_email;
 perform 1 from public.profiles where id in(actor,target) order by id for update;
 if not exists(select 1 from public.profiles p join auth.users a on a.id=p.id where p.id=actor and p.is_admin and p.account_state='active' and p.verification_status<>'suspended' and a.email_confirmed_at is not null)
 or not exists(select 1 from private.active_auth_session(sid,actor) s where s.aal='aal2' and s.factor_status='verified') then raise exception 'Current MFA administrator required' using errcode='42501'; end if;
 select * into existing from private.staff_invitations where id=request_id;
 if found then
  if existing.inviter_id<>actor or existing.email<>invited_email or existing.permissions<>requested or existing.reason<>btrim(why) then raise exception 'Invitation request changed' using errcode='40001'; end if;
  return to_jsonb(existing);
 end if;
 if target=actor or (target is not null and not exists(select 1 from public.profiles where id=target and not is_admin and account_state='active' and verification_status<>'suspended')) or exists(select 1 from private.staff_access where user_id=target and cardinality(permissions)>0) then raise exception 'Choose an active account without staff access' using errcode='23514'; end if;
 if exists(select 1 from private.staff_invitations where email=invited_email and status='pending') then raise exception 'A pending invitation already exists; revoke or resend it' using errcode='40001'; end if;
 select revision into target_version from private.staff_access where user_id=target;
 insert into private.staff_invitations(id,email,inviter_id,invitee_id,permissions,target_revision,reason) values(request_id,invited_email,actor,target,requested,coalesce(target_version,0),btrim(why)) returning * into result;
 insert into private.staff_invitation_history(invitation_id,revision,action,actor_id,reason) values(result.id,result.revision,'created',actor,btrim(why));
 insert into private.audit(actor_id,event,resource_id,detail) values(actor,'staff.invitation_created',result.id,jsonb_build_object('revision',result.revision,'permissions',requested));
 return to_jsonb(result);
end $$;

create function private.respond_staff_invitation(iid uuid,actor uuid,sid uuid,expected integer,decision text,why text default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare i private.staff_invitations; current_version integer; current_permissions text[]; receipt uuid; next_version integer;
begin
 select * into i from private.staff_invitations where id=iid for update;
 if not found then raise exception 'Invitation not found' using errcode='P0002'; end if;
 perform 1 from public.profiles where id in(actor,i.inviter_id,i.invitee_id) order by id for update;
 if not exists(select 1 from private.active_auth_session(sid,actor)) or not exists(select 1 from public.profiles p join auth.users a on a.id=p.id where p.id=actor and p.account_state='active' and p.verification_status<>'suspended' and a.email_confirmed_at is not null) then raise exception 'Current verified account required' using errcode='42501'; end if;
 if decision in('resent','revoked') then
  if why is null or length(btrim(why)) not between 10 and 2000 then raise exception 'A reason is required' using errcode='23514'; end if;
  if not exists(select 1 from public.profiles where id=actor and is_admin) or not exists(select 1 from private.active_auth_session(sid,actor) s where s.aal='aal2' and s.factor_status='verified') then raise exception 'Current MFA administrator required' using errcode='42501'; end if;
 elsif decision in('accepted','declined') then
  perform 1 from auth.users where id=actor for share;
  if not exists(select 1 from public.profiles p join auth.users a on a.id=p.id where p.id=actor and lower(p.email)=i.email and lower(a.email)=i.email and a.email_confirmed_at is not null and (i.invitee_id is null or i.invitee_id=actor)) then raise exception 'Invitation belongs to another account' using errcode='42501'; end if;
 else raise exception 'Invalid invitation action' using errcode='23514'; end if;
 if i.revision<>expected then raise exception 'Invitation changed' using errcode='40001'; end if;
 if i.status<>'pending' then raise exception 'Invitation is no longer pending' using errcode='23514'; end if;
 if decision='resent' then
  if actor<>i.inviter_id then raise exception 'Only the original inviter can resend; revoke and create a new invitation instead' using errcode='42501'; end if;
  if i.updated_at>clock_timestamp()-interval '1 minute' then raise exception 'Wait before resending this invitation' using errcode='23514'; end if;
 end if;
 if decision in('accepted','resent') then
  if decision='accepted' and i.expires_at<=clock_timestamp() then raise exception 'Invitation expired' using errcode='23514'; end if;
  if not exists(select 1 from public.profiles p join auth.users a on a.id=p.id where p.id=i.inviter_id and p.is_admin and p.account_state='active' and p.verification_status<>'suspended' and a.email_confirmed_at is not null) then raise exception 'Inviter access is no longer active' using errcode='42501'; end if;
 end if;
 if decision='accepted' then
  if actor=i.inviter_id or exists(select 1 from public.profiles where id=actor and is_admin) then raise exception 'Account already has administrator access' using errcode='23514'; end if;
  select revision,permissions into current_version,current_permissions from private.staff_access where user_id=actor for update;
  if coalesce(current_version,0)<>i.target_revision or cardinality(coalesce(current_permissions,'{}'))>0 then raise exception 'Staff access changed after invitation; request a new invitation' using errcode='40001'; end if;
  next_version:=coalesce(current_version,0)+1;
  insert into private.staff_access(user_id,permissions,revision) values(actor,i.permissions,next_version) on conflict(user_id) do update set permissions=excluded.permissions,revision=excluded.revision,updated_at=clock_timestamp();
  insert into private.staff_access_changes(user_id,actor_id,revision,permissions,reason) values(actor,i.inviter_id,next_version,i.permissions,'role_assignment') returning id into receipt;
  insert into private.outbox(event_type,resource_type,resource_id,actor_id,recipient_ids,metadata) values('staff.access_changed','staff_access_change',receipt,i.inviter_id,array(select distinct id from public.profiles where id=actor or(is_admin and account_state='active' and verification_status<>'suspended')),jsonb_build_object('revision',next_version));
  insert into private.audit(actor_id,event,resource_id,detail) values(actor,'staff.access_changed',actor,jsonb_build_object('revision',next_version,'reason','role_assignment','receipt_id',receipt,'invitation_id',i.id));
 end if;
 update private.staff_invitations set status=case when decision='resent' then 'pending' else decision end,revision=revision+1,invitee_id=case when decision in('accepted','declined') then actor else invitee_id end,expires_at=case when decision='resent' then clock_timestamp()+interval '7 days' else expires_at end,responded_at=case when decision='resent' then null else clock_timestamp() end,updated_at=clock_timestamp() where id=i.id returning * into i;
 insert into private.staff_invitation_history(invitation_id,revision,action,actor_id,reason) values(i.id,i.revision,decision,actor,why);
 insert into private.audit(actor_id,event,resource_id,detail) values(actor,'staff.invitation_'||decision,i.id,jsonb_build_object('revision',i.revision));
 return to_jsonb(i);
end $$;
revoke all on function private.create_staff_invitation(uuid,uuid,uuid,text,text[],text),private.respond_staff_invitation(uuid,uuid,uuid,integer,text,text) from public,anon,authenticated,service_role,supabase_auth_admin;
grant execute on function private.create_staff_invitation(uuid,uuid,uuid,text,text[],text),private.respond_staff_invitation(uuid,uuid,uuid,integer,text,text) to pitchside_api;
