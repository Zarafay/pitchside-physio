-- Explicit real SMTP transport; local Mailpit/SES ownership remains separate.
alter table private.deliveries drop constraint email_provider_binding;
alter table private.deliveries add constraint email_provider_binding check (
  (email_provider is null and email_provider_scope is null)
  or (email_provider is not null and email_provider in ('mailpit','ses','smtp') and channel='email'
      and email_provider_scope is not null
      and length(email_provider_scope) between 1 and 1024)
);

-- Owner-managed opt-in for real email while the application stays local.
-- Empty by default. Never redirect another recipient's mail to the operator.
create table private.smtp_routes (
 user_id uuid primary key references public.profiles(id) on delete cascade,
 recipient text not null check(length(recipient) between 3 and 320 and recipient=lower(recipient)),
 provider_scope text not null check(length(provider_scope) between 1 and 1024),
 enabled boolean not null default false,
 event_types text[] not null check(cardinality(event_types) between 1 and 30),
 enabled_after timestamptz not null default clock_timestamp()
);
revoke all on private.smtp_routes from public,anon,authenticated,pitchside_api;
grant select on private.smtp_routes to pitchside_api;
alter table private.smtp_routes enable row level security;
create policy smtp_routes_runtime_read on private.smtp_routes for select to pitchside_api using(true);

create function private.route_opted_in_smtp_email() returns trigger
language plpgsql security definer set search_path='' as $$
declare scope text;
begin
 if new.channel='email' and new.email_provider is null and new.user_id is not null
 and new.delivery_role='primary' and new.invitation_id is null then
  select r.provider_scope into scope
  from private.smtp_routes r join public.profiles p on p.id=r.user_id
  join public.notifications n on n.id=new.notification_id and n.user_id=r.user_id
  join private.outbox e on e.id=n.event_id
  where r.user_id=new.user_id and r.enabled and r.recipient=lower(p.email)
    and e.created_at>=r.enabled_after and e.event_type=any(r.event_types)
    and e.queue_scope is null;
  if scope is not null then new.email_provider:='smtp';new.email_provider_scope:=scope;end if;
 end if;
 return new;
end $$;
revoke all on function private.route_opted_in_smtp_email() from public,anon,authenticated,pitchside_api;
create trigger route_opted_in_smtp_email before insert on private.deliveries
for each row execute function private.route_opted_in_smtp_email();
