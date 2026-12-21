-- Agreed non-financial booking changes. Original and proposed terms are private,
-- immutable snapshots; browser roles cannot read or mutate this history directly.
create table private.booking_detail_changes (
 id uuid primary key default gen_random_uuid(),
 booking_id uuid not null references public.bookings,
 proposer_id uuid not null references public.profiles,
 command_id uuid not null,
 base_job_version integer not null check(base_job_version>0),
 base_schedule_version integer not null check(base_schedule_version>0),
 original jsonb not null check(jsonb_typeof(original)='object'),
 proposed jsonb not null check(jsonb_typeof(proposed)='object' and proposed<>original),
 status text not null default 'pending' check(status in('pending','accepted','declined','withdrawn','expired')),
 created_at timestamptz not null default clock_timestamp(),
 expires_at timestamptz not null,
 responded_at timestamptz,
 responder_id uuid references public.profiles,
 expiry_reason text check(expiry_reason in('booking_changed','authority_changed','deadline')),
 policy_version text not null,
 unique(proposer_id,command_id),
 check(expires_at>created_at),
 check((status='pending')=(responded_at is null)),
 check((status='expired')=(expiry_reason is not null)),
 check((status in('accepted','declined','withdrawn'))=(responder_id is not null))
);
create unique index booking_details_one_pending on private.booking_detail_changes(booking_id) where status='pending';
create index booking_details_history on private.booking_detail_changes(booking_id,created_at desc,id);
create index booking_details_due on private.booking_detail_changes(expires_at,booking_id) where status='pending';
alter table private.booking_detail_changes enable row level security;
create policy runtime on private.booking_detail_changes to pitchside_api using(true) with check(true);
revoke all on private.booking_detail_changes from public,anon,authenticated,pitchside_api;
grant select,insert on private.booking_detail_changes to pitchside_api;
grant update(status,responded_at,responder_id,expiry_reason) on private.booking_detail_changes to pitchside_api;

create function private.booking_detail_history_immutable() returns trigger language plpgsql set search_path='' as $$
begin
 if old.status<>'pending' or (to_jsonb(new)-array['status','responded_at','responder_id','expiry_reason'])
   is distinct from (to_jsonb(old)-array['status','responded_at','responder_id','expiry_reason']) then
  raise exception 'Booking detail history is immutable' using errcode='23514';
 end if;
 return new;
end $$;
create trigger booking_detail_history_immutable before update on private.booking_detail_changes for each row execute function private.booking_detail_history_immutable();
revoke all on function private.booking_detail_history_immutable() from public,anon,authenticated;

create function private.booking_detail_snapshot(jid uuid) returns jsonb language sql stable security definer set search_path='' as $$
 select jsonb_build_object('title',title,'sport',sport,'county',county,'venue',venue,'profession',profession,
 'description',description,'duties',duties,'equipment',equipment,'contact_name',contact_name,'contact_phone',contact_phone)
 from public.jobs where id=jid
$$;
create function private.booking_detail_inactive(rid uuid) returns text language sql volatile security definer set search_path='' as $$
 select case
 when b.status<>'confirmed' or b.payment_status<>'paid' or b.identity_revealed_at is null
  or j.version<>r.base_job_version or b.schedule_version<>r.base_schedule_version
  or private.booking_detail_snapshot(j.id)<>r.original
  or exists(select 1 from private.replacement_requests x where x.job_id=b.job_id and x.status in('open','confirmed')) then 'booking_changed'
 when r.proposer_id not in(b.requester_id,b.practitioner_id)
  or exists(select 1 from public.profiles p where p.id in(b.requester_id,b.practitioner_id) and (p.account_state<>'active' or p.verification_status='suspended'))
  or (j.organisation_id is not null and not exists(select 1 from public.memberships m where m.organisation_id=j.organisation_id and m.user_id=b.requester_id and m.role in('owner','manager'))) then 'authority_changed'
 when least(r.expires_at,b.starts_at)<=clock_timestamp() then 'deadline' else null end
 from private.booking_detail_changes r join public.bookings b on b.id=r.booking_id join public.jobs j on j.id=b.job_id where r.id=rid
$$;
create function private.can_read_booking_details(bid uuid,uid uuid) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from public.bookings b join public.jobs j on j.id=b.job_id join public.profiles p on p.id=uid
 where b.id=bid and b.identity_revealed_at is not null and p.account_state='active' and p.verification_status<>'suspended'
 and (uid in(b.practitioner_id,b.payer_id) or (j.organisation_id is null and uid=b.requester_id)
 or exists(select 1 from public.memberships m where m.organisation_id=j.organisation_id and m.user_id=uid and m.role in('owner','manager'))))
$$;
create function private.can_read_booking_detail_notice(eid uuid,uid uuid) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from private.outbox e join private.booking_detail_changes r on r.id=e.resource_id
 where e.id=eid and e.resource_type='booking_detail_change' and uid=any(e.recipient_ids)
 and private.can_read_booking_details(r.booking_id,uid)
 and ((e.event_type='booking.details_proposed' and e.actor_id=r.proposer_id)
 or (e.event_type='booking.details_changed' and r.status='accepted' and e.actor_id=r.responder_id)
 or (e.event_type='booking.details_declined' and r.status='declined' and e.actor_id=r.responder_id)
 or (e.event_type='booking.details_withdrawn' and r.status='withdrawn' and e.actor_id=r.responder_id)
 or (e.event_type='booking.details_expired' and r.status='expired' and e.actor_id is null)))
$$;
revoke all on function private.booking_detail_snapshot(uuid),private.booking_detail_inactive(uuid),private.can_read_booking_details(uuid,uuid),private.can_read_booking_detail_notice(uuid,uuid) from public,anon,authenticated;
grant execute on function private.booking_detail_snapshot(uuid),private.booking_detail_inactive(uuid),private.can_read_booking_details(uuid,uuid),private.can_read_booking_detail_notice(uuid,uuid) to pitchside_api;

do $$
declare definition text; anchor text:='when o.event_type=''payout.details_changed''';
begin
 definition:=pg_get_functiondef('public.can_read_notification(uuid)'::regprocedure);
 if position(anchor in definition)=0 then raise exception 'Notification guard anchor missing'; end if;
 definition:=replace(definition,anchor,'when o.resource_type=''booking_detail_change'' then private.can_read_booking_detail_notice(o.id,n.user_id)'||chr(10)||anchor);
 execute definition;
 definition:=pg_get_functiondef('private.finish_account_closure(uuid,uuid)'::regprocedure);
 anchor:='''payout_destination_security_receipts'',(select';
 if position(anchor in definition)=0 then raise exception 'Closure report anchor missing'; end if;
 definition:=replace(definition,anchor,'''booking_detail_agreements'',(select count(*) from private.booking_detail_changes r join public.bookings b on b.id=r.booking_id where uid in(b.requester_id,b.practitioner_id,b.payer_id)),'||chr(10)||anchor);
 execute definition;
end $$;
