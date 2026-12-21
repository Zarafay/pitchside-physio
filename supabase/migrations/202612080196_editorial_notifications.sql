create table private.editorial_changes (
 id uuid primary key default gen_random_uuid(),
 surface text not null check(surface in ('content','policy','article')),
 subject_key text not null,
 revision integer not null check(revision>0),
 action text not null check(action in ('draft','publish','restore','unpublish')),
 history_id uuid,
 actor_id uuid references public.profiles on delete set null,
 recipient_ids uuid[] not null check(cardinality(recipient_ids)>0),
 created_at timestamptz not null default clock_timestamp(),
 unique(surface,subject_key,revision),
 check(action<>'unpublish' or surface='article'),
 check((surface='content' and subject_key='site') or
       (surface='policy' and subject_key in ('platform','terms','privacy','cancellation') and history_id is not null) or
       (surface='article' and subject_key ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' and history_id is not null))
);
create index editorial_changes_recent on private.editorial_changes(created_at desc,id);
revoke all on private.editorial_changes from public,anon,authenticated,service_role,supabase_auth_admin;
grant select,insert on private.editorial_changes to pitchside_api;
create function private.editorial_source_exists(change_id uuid) returns boolean
language sql stable security definer set search_path='' as $$
 select exists(select 1 from private.editorial_changes c where c.id=change_id and case c.surface
 when 'content' then exists(select 1 from private.site_content s where s.id and s.revision>=c.revision)
 when 'policy' then exists(select 1 from private.policy_page_history h where h.id=c.history_id and h.slug=c.subject_key and h.revision=c.revision and h.action=c.action and h.actor_id is not distinct from c.actor_id)
 when 'article' then exists(select 1 from private.article_history h where h.id=c.history_id and h.article_id::text=c.subject_key and h.revision=c.revision and h.action=c.action and h.actor_id is not distinct from c.actor_id)
 else false end)
$$;
create function private.can_read_editorial_notice(event_id uuid,viewer uuid) returns boolean
language sql stable security definer set search_path='' as $$
 select exists(select 1 from private.outbox o join private.editorial_changes c on c.id=o.resource_id
 join public.profiles p on p.id=viewer
 where o.id=event_id and o.resource_type='editorial_change'
 and o.event_type='editorial.'||c.surface||'_'||c.action
 and o.actor_id is not distinct from c.actor_id and o.metadata='{}'::jsonb
 and o.recipient_ids=c.recipient_ids and viewer=any(c.recipient_ids)
 and p.is_admin and p.account_state='active' and p.verification_status<>'suspended'
 and private.editorial_source_exists(c.id))
$$;
revoke all on function private.editorial_source_exists(uuid),private.can_read_editorial_notice(uuid,uuid) from public,anon,authenticated,service_role,supabase_auth_admin;
grant execute on function private.editorial_source_exists(uuid),private.can_read_editorial_notice(uuid,uuid) to pitchside_api;
do $$ declare definition text; begin
 definition:=pg_get_functiondef('public.can_read_notification(uuid)'::regprocedure);
 if position('when o.resource_type=''advert_order''' in definition)=0 then raise exception 'Notification visibility anchor missing'; end if;
 execute replace(definition,'when o.resource_type=''advert_order''','when o.event_type like ''editorial.%'' or o.resource_type=''editorial_change'' then private.can_read_editorial_notice(o.id,n.user_id) when o.resource_type=''advert_order''');
end $$;
