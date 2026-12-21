create table private.replacement_requests(
 id uuid primary key default gen_random_uuid(),
 original_booking_id uuid not null references public.bookings on delete cascade,
 job_id uuid not null unique references public.jobs on delete cascade,
 initiator_id uuid not null references public.profiles,
 request_key uuid not null,
 input_hash text not null,
 original_schedule_version integer not null,
 case_id uuid references public.cases on delete set null,
 status text not null default 'open' check(status in('open','confirmed','withdrawn')),
 confirmed_booking_id uuid references public.bookings on delete set null,
 authority_confirmed_at timestamptz not null default clock_timestamp(),
 payer_acknowledged_at timestamptz not null default clock_timestamp(),
 original_review_acknowledged_at timestamptz not null default clock_timestamp(),
 created_at timestamptz not null default clock_timestamp(),
 updated_at timestamptz not null default clock_timestamp(),
 unique(initiator_id,request_key)
);
create unique index one_active_replacement on private.replacement_requests(original_booking_id) where status in('open','confirmed');
revoke all on private.replacement_requests from public,anon,authenticated;
grant select,insert on private.replacement_requests to pitchside_api;
create trigger live_replacement before insert on private.replacement_requests
 for each row execute function private.guard_live_account_write('initiator_id');

-- Job transitions are the common boundary for simulator/provider confirmation,
-- requester withdrawal, administrative removal and cancellation settlement.
create function private.replacement_job_transition() returns trigger
language plpgsql security definer set search_path='' as $$
declare r private.replacement_requests; b public.bookings; next_state text; event_name text; recipients uuid[]; confirmed uuid;
begin
 select * into r from private.replacement_requests where job_id=new.id for update;
 if not found or r.status='withdrawn' then return new; end if;
 if new.status='filled' then
  select id into confirmed from public.bookings where job_id=new.id and status='confirmed' and payment_status='paid' order by created_at desc limit 1;
  if confirmed is null then return new; end if;
  next_state:='confirmed'; event_name:='replacement.confirmed';
 elsif new.status='closed' and not exists(select 1 from public.bookings where job_id=new.id and status in('awaiting_payment','confirmed','awaiting_completion','completed','disputed')) then
  next_state:='withdrawn';event_name:='replacement.withdrawn';
 else return new;
 end if;
 if r.status=next_state then return new; end if;
 update private.replacement_requests set status=next_state,confirmed_booking_id=coalesce(confirmed,confirmed_booking_id),updated_at=clock_timestamp() where id=r.id;
 select * into b from public.bookings where id=r.original_booking_id;
 select array_agg(distinct uid) into recipients from (
  select unnest(array[r.initiator_id,b.requester_id,b.practitioner_id,b.payer_id]) uid
  union select m.user_id from public.memberships m join public.jobs j on j.organisation_id=m.organisation_id where j.id=b.job_id and m.role in('owner','manager')
 ) audience;
 insert into private.outbox(event_type,resource_type,resource_id,actor_id,recipient_ids,metadata)
 values(event_name,'replacement_request',r.id,null,recipients,'{}');
 return new;
end $$;
revoke all on function private.replacement_job_transition() from public,anon,authenticated;
create trigger replacement_job_transition after update of status on public.jobs
 for each row when(old.status is distinct from new.status) execute function private.replacement_job_transition();
