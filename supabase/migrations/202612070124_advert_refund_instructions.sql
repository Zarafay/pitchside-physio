-- Immutable refund decisions reserve captured advert funds before any provider
-- dispatch is enabled. Recording/cancelling an instruction never returns money.
create table private.advert_refund_instructions (
 id uuid primary key,
 order_id uuid not null references private.advert_payment_orders,
 job_id uuid not null references public.jobs,
 payer_id uuid not null references public.profiles,
 capture_ledger_id uuid not null references public.payments,
 platform_id text not null,
 object_id text not null,
 amount integer not null check(amount>0),
 currency text not null check(currency='eur'),
 expected_remaining integer not null check(expected_remaining>=amount),
 reason text not null check(length(reason) between 10 and 500),
 actor_id uuid not null references public.profiles,
 auth_session_id uuid not null,
 status text not null default 'queued' check(status in('queued','cancelled')),
 revision integer not null default 1 check(revision>0),
 cancel_command_id uuid unique,
 cancelled_by uuid references public.profiles,
 cancel_session_id uuid,
 cancel_reason text check(length(cancel_reason) between 10 and 500),
 created_at timestamptz not null default clock_timestamp(),
 updated_at timestamptz not null default clock_timestamp(),
 check((status='queued' and cancel_command_id is null and cancelled_by is null and cancel_session_id is null and cancel_reason is null and revision=1)
    or (status='cancelled' and cancel_command_id is not null and cancelled_by is not null and cancel_session_id is not null and cancel_reason is not null and revision=2))
);
create index advert_refund_instruction_history on private.advert_refund_instructions(order_id,created_at desc,id desc);
alter table private.advert_refund_instructions enable row level security;
create policy advert_refund_instruction_runtime on private.advert_refund_instructions to pitchside_api using(true) with check(true);
revoke all on private.advert_refund_instructions from public,anon,authenticated;
grant select,insert on private.advert_refund_instructions to pitchside_api;
grant update(status,revision,cancel_command_id,cancelled_by,cancel_session_id,cancel_reason,updated_at) on private.advert_refund_instructions to pitchside_api;

create table private.advert_refund_decisions (
 id uuid primary key default gen_random_uuid(),
 instruction_id uuid not null references private.advert_refund_instructions,
 revision integer not null,
 status text not null check(status in('queued','cancelled')),
 actor_id uuid not null,
 auth_session_id uuid not null,
 reason text not null,
 created_at timestamptz not null default clock_timestamp(),
 unique(instruction_id,revision)
);
alter table private.advert_refund_decisions enable row level security;
create policy advert_refund_decision_runtime on private.advert_refund_decisions to pitchside_api using(true) with check(true);
revoke all on private.advert_refund_decisions from public,anon,authenticated;
grant select on private.advert_refund_decisions to pitchside_api;

create function private.guard_advert_refund_instruction() returns trigger language plpgsql set search_path='' as $$
declare a private.advert_payment_orders; p public.payments; remaining integer; actor uuid; session_id uuid;
begin
 select * into a from private.advert_payment_orders where id=new.order_id for update;
 if tg_op='INSERT' then
  select * into p from public.payments where id=a.paid_ledger_id;
  if a.captured_at is null or a.provider_object_id is null or p.id is null
   or (new.job_id,new.payer_id,new.capture_ledger_id,new.platform_id,new.object_id,new.currency)
      is distinct from (a.job_id,a.payer_id,a.paid_ledger_id,a.platform_id,a.provider_object_id,a.currency)
   or (p.job_id,p.payer_id,p.amount,p.kind,p.status,p.provider)
      is distinct from (a.job_id,a.payer_id,a.amount,'advert'::text,'paid'::text,'stripe_test'::text)
   or p.booking_id is not null or new.status<>'queued' or new.revision<>1 then
   raise exception 'Verified advert capture is required' using errcode='23514';
  end if;
  select a.amount-coalesce(sum(amount),0)::integer into remaining from private.advert_refund_instructions where order_id=a.id and status='queued';
  if new.expected_remaining<>remaining or new.amount>remaining then
   raise exception 'Advert refundable amount changed' using errcode='23514';
  end if;
  actor:=new.actor_id;session_id:=new.auth_session_id;
 else
  if (new.id,new.order_id,new.job_id,new.payer_id,new.capture_ledger_id,new.platform_id,new.object_id,new.amount,new.currency,new.expected_remaining,new.reason,new.actor_id,new.auth_session_id,new.created_at)
   is distinct from (old.id,old.order_id,old.job_id,old.payer_id,old.capture_ledger_id,old.platform_id,old.object_id,old.amount,old.currency,old.expected_remaining,old.reason,old.actor_id,old.auth_session_id,old.created_at)
   or old.status<>'queued' or new.status<>'cancelled' or new.revision<>old.revision+1 then
   raise exception 'Advert refund decision is immutable' using errcode='42501';
  end if;
  actor:=new.cancelled_by;session_id:=new.cancel_session_id;
 end if;
 perform 1 from public.profiles where id=actor for share;
 if not private.has_staff_permission(actor,'finance') or not exists(
  select 1 from private.active_auth_session(session_id,actor) s where s.aal='aal2' and s.factor_status='verified'
 ) then raise exception 'Current finance MFA required' using errcode='42501'; end if;
 return new;
end $$;
create trigger advert_refund_instruction_guard before insert or update on private.advert_refund_instructions for each row execute function private.guard_advert_refund_instruction();
create function private.record_advert_refund_decision() returns trigger language plpgsql security definer set search_path='' as $$
begin
 insert into private.advert_refund_decisions(instruction_id,revision,status,actor_id,auth_session_id,reason)
 values(new.id,new.revision,new.status,case when new.status='queued' then new.actor_id else new.cancelled_by end,
 case when new.status='queued' then new.auth_session_id else new.cancel_session_id end,
 case when new.status='queued' then new.reason else new.cancel_reason end);
 return new;
end $$;
revoke all on function private.record_advert_refund_decision() from public,anon,authenticated,pitchside_api;
create trigger advert_refund_decision_receipt after insert or update on private.advert_refund_instructions for each row execute function private.record_advert_refund_decision();
create function private.immutable_advert_refund_decision() returns trigger language plpgsql set search_path='' as $$
begin raise exception 'Advert refund receipt is immutable' using errcode='42501'; end $$;
create trigger advert_refund_decision_immutable before update on private.advert_refund_decisions for each row execute function private.immutable_advert_refund_decision();

create or replace function private.can_read_advert_payment_notice(eid uuid,uid uuid) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from private.outbox e join private.advert_payment_orders a on e.resource_type='advert_order' and a.id=e.resource_id
 join public.profiles p on p.id=uid where e.id=eid and uid=any(e.recipient_ids)
 and p.account_state='active' and p.verification_status<>'suspended'
 and ((a.payer_id=uid and e.event_type='advert.payment_succeeded' and a.captured_at is not null and e.metadata->>'ledger_id'=a.paid_ledger_id::text)
 or (a.payer_id=uid and e.event_type='advert.payment_failed' and a.captured_at is null and a.status in('pending','cancelled')
 and e.metadata->>'notice_revision'=a.notice_revision::text and a.last_event_type in('payment_intent.payment_failed','payment_intent.canceled'))
 or (e.event_type='advert.refund_updated' and (a.payer_id=uid or private.has_staff_permission(uid,'finance')) and exists(
 select 1 from private.advert_refund_instructions r where r.order_id=a.id and r.id::text=e.metadata->>'refund_instruction_id'
 and r.revision::text=e.metadata->>'refund_revision' and r.status=e.metadata->>'refund_status'))))
$$;
