-- A role change or leave/rejoin invalidates consent based on the old membership.
alter table public.memberships add column revision uuid not null default gen_random_uuid();
create function private.revise_membership() returns trigger
language plpgsql set search_path='' as $$
begin
  if new.role is distinct from old.role then new.revision=gen_random_uuid(); end if;
  return new;
end $$;
revoke all on function private.revise_membership() from public,anon,authenticated;
create trigger membership_revision before update on public.memberships
for each row execute function private.revise_membership();

create table private.ownership_requests(
  id uuid primary key default gen_random_uuid(),
  organisation_id uuid not null references public.organisations on delete cascade,
  proposer_id uuid not null references public.profiles,
  target_id uuid not null references public.profiles,
  proposer_revision uuid not null,
  target_revision uuid not null,
  status text not null default 'pending' check(status in ('pending','accepted','declined','revoked','expired')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  responded_at timestamptz,
  check(proposer_id<>target_id),
  check(expires_at>created_at),
  check((status='pending')=(responded_at is null))
);
create unique index ownership_one_pending on private.ownership_requests(organisation_id) where status='pending';
create index ownership_expiry on private.ownership_requests(expires_at,id) where status='pending';
create index ownership_target on private.ownership_requests(target_id,created_at desc);
revoke all on private.ownership_requests from public,anon,authenticated;
grant select,insert,update,delete on private.ownership_requests to pitchside_api;
