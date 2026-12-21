-- Positional arguments avoid shadowing by the transition event_id column.
create or replace function private.can_read_support_notice(event_id uuid, reader_id uuid) returns boolean
language sql stable security definer set search_path='' as $$
 select exists(select 1 from private.outbox e
 join private.support_case_transitions t on t.event_id=e.id and t.case_id=e.resource_id
 join private.support_cases c on c.id=t.case_id
 join public.profiles p on p.id=$2
 where e.id=$1 and e.resource_type='support_case' and  $2=any(e.recipient_ids)
 and e.actor_id=t.actor_id and e.metadata->>'case_version'=t.to_version::text
 and c.version=t.to_version and c.status=t.status and c.assigned_to is not distinct from t.assigned_to
 and p.account_state='active' and p.verification_status<>'suspended'
 and ((e.event_type='support.case_assigned' and t.action='assign' and p.is_admin and c.assigned_to=$2)
 or (e.event_type='support.case_status_changed' and t.action='status' and
   (p.is_admin or (c.requester_id=$2 and exists(select 1 from public.conversation_members m where m.conversation_id=c.conversation_id and m.user_id=$2 and m.access_kind='participant'))))))
$$;
