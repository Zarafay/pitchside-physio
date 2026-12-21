-- Independent finance staff. Other department permissions are not implied.
alter table private.staff_access drop constraint staff_access_permissions_check;
alter table private.staff_access add constraint staff_access_permissions_check check(permissions <@ array['support','verification','finance']::text[] and cardinality(permissions)<=3);
create or replace function private.has_staff_permission(uid uuid, permission text) returns boolean
language sql stable security definer set search_path='' as $$
 select permission in('support','verification','finance') and exists(select 1 from public.profiles p where p.id=uid
 and p.account_state='active' and p.verification_status<>'suspended'
 and(p.is_admin or exists(select 1 from private.staff_access s where s.user_id=uid and permission=any(s.permissions))))
$$;
create or replace function private.change_staff_access(target uuid, actor uuid, session_id uuid, expected_revision integer, requested_permissions text[], change_reason text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare current_revision integer; prior_permissions text[]; receipt uuid; next_revision integer;
begin
 perform 1 from public.profiles where id in(target,actor) order by id for update;
 if not exists(select 1 from public.profiles p join auth.sessions s on s.user_id=p.id
 join auth.mfa_factors f on f.id=s.factor_id and f.user_id=p.id
 join auth.users a on a.id=p.id and a.email_confirmed_at is not null
 where p.id=actor and p.is_admin and p.account_state='active' and p.verification_status<>'suspended'
 and s.id=session_id and s.aal='aal2' and f.status='verified'
 and(s.not_after is null or s.not_after>clock_timestamp())) then
 raise exception 'Current MFA administrator required' using errcode='42501'; end if;
 if target=actor or not exists(select 1 from public.profiles where id=target and account_state='active' and verification_status<>'suspended' and not is_admin) then
 raise exception 'Choose an active non-administrator account' using errcode='23514'; end if;
 if requested_permissions is null or not(requested_permissions <@ array['support','verification','finance']::text[]) or cardinality(requested_permissions)>3 or array_position(requested_permissions,null) is not null then
 raise exception 'Unsupported staff permissions' using errcode='23514'; end if;
 if cardinality(requested_permissions)<>(select count(distinct p) from unnest(requested_permissions) p) then raise exception 'Duplicate staff permissions' using errcode='23514'; end if;
 requested_permissions:=array(select p from unnest(requested_permissions) p order by p);
 if (cardinality(requested_permissions)=0)<>(change_reason='access_removed') then raise exception 'Access-change reason does not match permissions' using errcode='23514'; end if;
 if change_reason not in('role_assignment','role_change','access_removed') or change_reason is null then
 raise exception 'A valid access-change reason is required' using errcode='23514'; end if;
 select revision,permissions into current_revision,prior_permissions from private.staff_access where user_id=target for update;
 if coalesce(current_revision,0)<>expected_revision then raise exception 'Staff access changed; refresh before saving' using errcode='40001'; end if;
 if coalesce(prior_permissions,'{}')=requested_permissions then raise exception 'Staff access is unchanged' using errcode='23514'; end if;
 next_revision:=coalesce(current_revision,0)+1;
 insert into private.staff_access(user_id,permissions,revision) values(target,requested_permissions,next_revision)
 on conflict(user_id) do update set permissions=excluded.permissions,revision=excluded.revision,updated_at=clock_timestamp();
 insert into private.staff_access_changes(user_id,actor_id,revision,permissions,reason)
 values(target,actor,next_revision,requested_permissions,change_reason) returning id into receipt;
 insert into private.outbox(event_type,resource_type,resource_id,actor_id,recipient_ids,metadata)
 values('staff.access_changed','staff_access_change',receipt,actor,
 array(select distinct id from public.profiles where id=target or(is_admin and account_state='active' and verification_status<>'suspended')),
 jsonb_build_object('revision',next_revision));
 insert into private.audit(actor_id,event,resource_id,detail) values(actor,'staff.access_changed',target,jsonb_build_object('revision',next_revision,'reason',change_reason,'receipt_id',receipt));
 return jsonb_build_object('user_id',target,'permissions',requested_permissions,'revision',next_revision);
end $$;


create or replace function private.can_read_bank_payout_notice(eid uuid,uid uuid) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from private.outbox e join private.bank_payout_transitions t on t.id=e.resource_id
 join private.bank_payouts b on b.id=t.payout_id join private.connect_accounts a on a.id=b.connect_id join public.profiles p on p.id=uid
 where e.id=eid and e.resource_type='bank_payout_transition' and e.actor_id is null and uid=any(e.recipient_ids)
 and e.metadata->>'revision'=t.revision::text and b.revision=t.revision and b.status=t.status and b.arrival_date=t.arrival_date
 and b.synced_generation=b.generation and b.sync_error is null and b.checked_at>now()-interval '1 day'
 and p.account_state='active' and p.verification_status<>'suspended'
 and ((uid=a.user_id and p.is_practitioner) or(private.has_staff_permission(uid,'finance') and b.status='failed'))
 and (e.event_type='payout.updated' or(e.event_type='payout.pending' and b.status='pending')
 or(e.event_type='payout.in_transit' and b.status='in_transit') or(e.event_type='payout.paid' and b.status='paid')
 or(e.event_type='payout.failed' and b.status='failed') or(e.event_type='payout.canceled' and b.status='canceled')))
$$;

create or replace function private.can_read_transfer_notice(eid uuid,uid uuid) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from private.outbox e join private.practitioner_transfers t on t.id=e.resource_id
 join public.bookings b on b.id=t.booking_id join public.profiles p on p.id=uid
 where e.id=eid and e.resource_type='practitioner_transfer' and uid=any(e.recipient_ids)
 and e.metadata->>'revision'=t.revision::text and p.account_state='active' and p.verification_status<>'suspended'
 and ((e.event_type='transfer.submitted' and t.status='submitted' and t.amount_reversed=0 and uid=b.practitioner_id)
 or(e.event_type='transfer.failed' and t.status='held' and (uid=b.practitioner_id or private.has_staff_permission(uid,'finance')))
 or(e.event_type='payout.reversed' and t.amount_reversed>0 and (uid=b.practitioner_id or private.has_staff_permission(uid,'finance')))))
$$;

create function private.can_read_finance_notice(eid uuid,uid uuid) returns boolean
language sql stable security definer set search_path='' as $$
 select exists(select 1 from private.outbox e join public.profiles p on p.id=uid
 where e.id=eid and uid=any(e.recipient_ids) and p.account_state='active' and p.verification_status<>'suspended'
 and (private.has_staff_permission(uid,'finance') or (
 e.event_type in('refund.requested','refund.processing','refund.succeeded','refund.failed','payment.cancellation_confirmed','payment.late_success_review')
 and e.resource_type='booking' and exists(select 1 from public.bookings b where b.id=e.resource_id and b.payer_id=uid))))
$$;
revoke all on function private.can_read_finance_notice(uuid,uuid) from public,anon,authenticated;
grant execute on function private.can_read_finance_notice(uuid,uuid) to pitchside_api;

create or replace function public.can_read_notification(notification_id uuid) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from public.notifications n join private.outbox o on o.id=n.event_id join public.profiles p on p.id=n.user_id
 where n.id=notification_id and n.user_id=auth.uid() and case
 when (o.event_type like 'finance.%' or o.event_type like 'chargeback.%' or o.event_type like 'refund.%' or o.event_type like 'payment.cancellation_%' or o.event_type='payment.late_success_review') then private.can_read_finance_notice(o.id,n.user_id)
 when o.resource_type='credential' or o.event_type='account.practitioner_registered' then private.can_read_verification_notice(o.id,n.user_id)
 when o.event_type='staff.access_changed' then private.can_read_staff_access_notice(o.id,n.user_id)
 when o.event_type='support.contact_received' then n.user_id=any(o.recipient_ids) and private.has_staff_permission(n.user_id,'support')
 when o.resource_type='bank_payout_transition' then private.can_read_bank_payout_notice(o.id,n.user_id)
 when o.event_type in('transfer.submitted','transfer.failed','payout.reversed') then private.can_read_transfer_notice(o.id,n.user_id)
 when o.event_type in('connect.ready','connect.action_required') then private.can_read_connect_notice(o.id,n.user_id)
 when o.event_type in('support.guest_message_received','support.guest_reply_sent') then private.can_read_guest_support_notice(o.id,n.user_id)
 when o.event_type='support.response_overdue' then private.can_read_support_overdue(o.id,n.user_id)
 when o.event_type in('support.case_assigned','support.case_status_changed') then private.can_read_support_notice(o.id,n.user_id)
 when o.event_type like 'ops.%' then n.user_id=any(o.recipient_ids) and p.is_admin and p.account_state='active' and p.verification_status<>'suspended'
 else true end)
$$;
