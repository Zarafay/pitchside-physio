alter table private.moderation_flags add column overdue_notice_version integer;
create table private.moderation_flag_notices (
 id uuid primary key default gen_random_uuid(),
 flag_id uuid not null references private.moderation_flags on delete cascade,
 flag_version integer not null,
 event_type text not null check(event_type in ('moderation.flag_assigned','moderation.flag_unassigned','moderation.flag_review_updated','moderation.flag_resolved','moderation.flag_overdue')),
 actor_id uuid references public.profiles on delete set null,
 previous_assigned_to uuid,
 recipient_ids uuid[] not null check(cardinality(recipient_ids)>0),
 created_at timestamptz not null default now(),
 unique(flag_id,flag_version,event_type)
);
revoke all on private.moderation_flag_notices from public,anon,authenticated,service_role,supabase_auth_admin;
grant select,insert on private.moderation_flag_notices to pitchside_api;
create index moderation_flags_overdue_unnoticed on private.moderation_flags(due_on,id) where state='open' and assigned_to is not null and overdue_notice_version is distinct from version;
create function private.can_read_flag_notice(event_id uuid, viewer uuid) returns boolean
language sql stable security definer set search_path='' as $$
 select exists(select 1 from private.outbox o
 join private.moderation_flag_notices n on n.id=o.resource_id
 join private.moderation_flags f on f.id=n.flag_id
 join public.profiles p on p.id=viewer
 where o.id=event_id and o.resource_type='moderation_flag_notice'
 and o.event_type=n.event_type and o.actor_id is not distinct from n.actor_id
 and o.recipient_ids=n.recipient_ids and o.metadata='{}'::jsonb
 and viewer=any(n.recipient_ids) and f.version=n.flag_version
 and p.is_admin and p.account_state='active' and p.verification_status<>'suspended'
 and case
 when n.event_type='moderation.flag_resolved' then f.state='resolved' and (viewer=f.assigned_to or viewer=f.actor_id)
 when n.event_type='moderation.flag_unassigned' then f.state='open' and viewer=n.previous_assigned_to and f.assigned_to is distinct from viewer
 when n.event_type='moderation.flag_overdue' then f.state='open' and viewer=f.assigned_to and f.due_on<(now() at time zone 'Europe/Dublin')::date
 else f.state='open' and viewer=f.assigned_to end)
$$;
revoke all on function private.can_read_flag_notice(uuid,uuid) from public,anon,authenticated,service_role,supabase_auth_admin;
grant execute on function private.can_read_flag_notice(uuid,uuid) to pitchside_api;
do $$ declare definition text; begin
 definition:=pg_get_functiondef('public.can_read_notification(uuid)'::regprocedure);
 if position('when o.resource_type=''advert_order''' in definition)=0 then raise exception 'Notification visibility anchor missing'; end if;
 execute replace(definition,'when o.resource_type=''advert_order''','when o.resource_type=''moderation_flag_notice'' then private.can_read_flag_notice(o.id,n.user_id) when o.resource_type=''advert_order''');
end $$;
