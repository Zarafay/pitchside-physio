-- Provision state when the booking is created, so profile-locked reviewers never
-- acquire a booking FK lock in the opposite order to payment/reschedule actions.
create table private.booking_eligibility_state (
 booking_id uuid primary key references public.bookings on delete cascade,
 practitioner_id uuid,
 phase text not null default 'unknown' check(phase in('unknown','clear','risk','inactive')),
 context_key text,
 revision integer not null default 0 check(revision>=0),
 checked_at timestamptz not null default '-infinity',
 changed_at timestamptz not null default clock_timestamp()
);
revoke all on private.booking_eligibility_state from public,anon,authenticated,pitchside_api;
grant select on private.booking_eligibility_state to pitchside_api;
grant update(practitioner_id,phase,context_key,revision,checked_at,changed_at) on private.booking_eligibility_state to pitchside_api;
create index booking_eligibility_due on private.booking_eligibility_state(checked_at,booking_id);
create function private.initialize_booking_eligibility() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 insert into private.booking_eligibility_state(booking_id) values(new.id);
 return new;
end $$;
revoke all on function private.initialize_booking_eligibility() from public,anon,authenticated,pitchside_api;
create trigger initialize_booking_eligibility after insert on public.bookings
 for each row execute function private.initialize_booking_eligibility();
insert into private.booking_eligibility_state(booking_id) select id from public.bookings;
