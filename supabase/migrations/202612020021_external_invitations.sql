alter table public.organisation_invites alter column invitee_id drop not null;
alter table public.organisation_invites add column invitee_email text;
update public.organisation_invites i set invitee_email=lower(trim(p.email)) from public.profiles p where p.id=i.invitee_id;
alter table public.organisation_invites alter column invitee_email set not null;
alter table public.organisation_invites add constraint invitation_normalised_email check(invitee_email=lower(trim(invitee_email)) and length(invitee_email) between 3 and 254);
alter table public.organisation_invites drop constraint organisation_invites_organisation_id_invitee_id_key;
alter table public.organisation_invites drop constraint organisation_invites_status_check;
alter table public.organisation_invites add constraint organisation_invites_status_check check(status in ('pending','accepted','declined','revoked','expired'));
alter table public.organisation_invites add column expires_at timestamptz not null default (now()+interval '7 days');
alter table public.organisation_invites add column last_sent_at timestamptz not null default now();
alter table public.organisation_invites add column generation integer not null default 1 check(generation>0);
alter table public.organisation_invites add column responded_at timestamptz;
create unique index invitation_pending_address on public.organisation_invites(organisation_id,invitee_email) where status='pending';
create index invitation_address_status on public.organisation_invites(invitee_email,status,expires_at);
-- Existing delivery claim fencing, retry, ambiguity and reconciliation apply to
-- address-bound invitations too. No fake auth/profile account is created.
alter table private.deliveries alter column notification_id drop not null;
alter table private.deliveries alter column user_id drop not null;
alter table private.deliveries add column invitation_id uuid references public.organisation_invites on delete cascade;
alter table private.deliveries add column invitation_event_id uuid references private.outbox on delete cascade;
alter table private.deliveries add constraint delivery_destination_kind check(
 (notification_id is not null and user_id is not null and invitation_id is null and invitation_event_id is null)
 or (notification_id is null and user_id is null and invitation_id is not null and invitation_event_id is not null and channel='email')
);
create unique index invitation_email_event on private.deliveries(invitation_event_id) where invitation_event_id is not null;
