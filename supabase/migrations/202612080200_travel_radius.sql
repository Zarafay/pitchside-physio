create table private.practitioner_travel_preferences (
 user_id uuid primary key references public.profiles on delete cascade,
 latitude double precision,
 longitude double precision,
 radius_km integer,
 revision integer not null default 1 check(revision>0),
 updated_at timestamptz not null default clock_timestamp(),
 check ((latitude is null and longitude is null and radius_km is null) or
   (latitude is not null and longitude is not null and radius_km is not null
    and latitude between -90 and 90 and longitude between -180 and 180
    and radius_km between 1 and 500))
);
alter table private.practitioner_travel_preferences enable row level security;
revoke all on private.practitioner_travel_preferences from public,anon,authenticated;
grant select,insert,update,delete on private.practitioner_travel_preferences to pitchside_api;
create policy runtime_travel on private.practitioner_travel_preferences to pitchside_api using(true) with check(true);
create trigger live_travel before insert or update on private.practitioner_travel_preferences
 for each row execute function private.guard_live_account_write('user_id');

create function private.clear_closed_travel_preferences() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 delete from private.practitioner_travel_preferences where user_id=new.id;
 return new;
end $$;
revoke all on function private.clear_closed_travel_preferences() from public,anon,authenticated,pitchside_api;
create trigger clear_closed_travel after update of account_state on public.profiles
 for each row when (new.account_state='closed' and old.account_state is distinct from new.account_state)
 execute function private.clear_closed_travel_preferences();

alter table public.jobs add column venue_latitude double precision,
 add column venue_longitude double precision,
 add constraint venue_point_pair check (
   (venue_latitude is null and venue_longitude is null) or
   (venue_latitude is not null and venue_longitude is not null and
    venue_latitude between -90 and 90 and venue_longitude between -180 and 180));
grant update(venue_latitude,venue_longitude) on public.jobs to pitchside_api;

-- Great-circle distance, not a road route or travel-time estimate.
create function private.distance_km(lat1 double precision,lon1 double precision,lat2 double precision,lon2 double precision)
 returns double precision language sql immutable strict parallel safe set search_path='' as $$
 select 6371.0088 * 2 * asin(sqrt(least(1::double precision,greatest(0::double precision,
   power(sin(radians(lat2-lat1)/2),2) + cos(radians(lat1))*cos(radians(lat2))*power(sin(radians(lon2-lon1)/2),2)))));
$$;
revoke all on function private.distance_km(double precision,double precision,double precision,double precision) from public,anon,authenticated;
grant execute on function private.distance_km(double precision,double precision,double precision,double precision) to pitchside_api;
