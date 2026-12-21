alter table public.profiles add column account_status_revision integer not null default 0;
create table private.account_status_changes(
 id uuid primary key default gen_random_uuid(),user_id uuid not null references public.profiles,
 actor_id uuid not null references public.profiles,revision integer not null check(revision>0),
 suspended boolean not null,created_at timestamptz not null default clock_timestamp(),
 unique(user_id,revision)
);
revoke all on private.account_status_changes from public,anon,authenticated,service_role,supabase_auth_admin;
grant select,insert on private.account_status_changes to pitchside_api;
create function private.can_read_account_status_notice(eid uuid,viewer uuid) returns boolean
language sql stable security definer set search_path='' as $$
 select exists(select 1 from private.outbox o join private.account_status_changes c on c.id=o.resource_id
 join public.profiles p on p.id=c.user_id
 where o.id=eid and o.resource_type='account_status_change'
 and o.event_type=case when c.suspended then 'account.suspended' else 'account.restored' end
 and o.actor_id=c.actor_id and o.metadata='{}'::jsonb and o.recipient_ids=array[c.user_id]
 and viewer=c.user_id and p.account_state='active' and p.account_status_revision=c.revision
 and (p.verification_status='suspended')=c.suspended)
$$;
revoke all on function private.can_read_account_status_notice(uuid,uuid) from public,anon,authenticated,service_role,supabase_auth_admin;
grant execute on function private.can_read_account_status_notice(uuid,uuid) to pitchside_api;
do $$ declare definition text; begin
 definition:=pg_get_functiondef('public.can_read_notification(uuid)'::regprocedure);
 if position('when o.resource_type=''advert_order''' in definition)=0 then raise exception 'Notification visibility anchor missing'; end if;
 execute replace(definition,'when o.resource_type=''advert_order''','when o.event_type in(''account.suspended'',''account.restored'') then private.can_read_account_status_notice(o.id,n.user_id) when o.resource_type=''advert_order''');
end $$;
