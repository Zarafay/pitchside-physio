-- Bind direct notification reads to current authority as well as original audience.
-- The helper only exposes whether the caller may read their own notification.
create function public.can_read_notification(notification_id uuid) returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.notifications n join private.outbox o on o.id=n.event_id
    join public.profiles p on p.id=n.user_id
    where n.id=notification_id and n.user_id=auth.uid()
      and (o.event_type not like 'ops.%' or (
        n.user_id=any(o.recipient_ids) and p.is_admin
        and p.account_state='active' and p.verification_status<>'suspended'
      ))
  );
$$;
revoke all on function public.can_read_notification(uuid) from public,anon;
grant execute on function public.can_read_notification(uuid) to authenticated;
alter policy own_notifications on public.notifications using (
  user_id=auth.uid() and (select public.has_active_session())
  and public.can_read_notification(id)
);
