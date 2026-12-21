alter table public.profiles
  add column profile_revision integer not null default 1 check(profile_revision>0),
  add constraint profile_minimum_fee_range check(minimum_fee between 0 and 10000000);
grant update(minimum_fee,profile_revision) on public.profiles to pitchside_api;
