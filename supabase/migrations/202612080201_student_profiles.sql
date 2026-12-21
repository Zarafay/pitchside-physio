create table private.student_profiles (
 user_id uuid primary key references public.profiles on delete cascade,
 institution text not null check(length(institution) between 2 and 160),
 course text not null check(length(course) between 2 and 160),
 study_year integer not null check(study_year between 1 and 12),
 completed_training text not null check(length(completed_training) between 3 and 3000),
 experience_competence text not null check(length(experience_competence) between 10 and 3000),
 revision integer not null default 1 check(revision>0),
 status text not null default 'pending' check(status in('pending','reviewed','needs_information')),
 review_note text not null default '' check(length(review_note)<=2000),
 reviewed_by uuid references public.profiles on delete set null,
 reviewed_at timestamptz,
 updated_at timestamptz not null default clock_timestamp()
);
create table private.student_profile_history (
 id uuid primary key default gen_random_uuid(),
 user_id uuid not null references public.profiles on delete cascade,
 revision integer not null check(revision>0),
 action text not null check(action in('submitted','reviewed','more_information')),
 document jsonb not null check(jsonb_typeof(document)='object'),
 actor_id uuid references public.profiles on delete set null,
 created_at timestamptz not null default clock_timestamp(),
 unique(user_id,revision)
);
create index student_review_queue on private.student_profiles(status,updated_at,user_id);
alter table private.student_profiles enable row level security;
alter table private.student_profile_history enable row level security;
revoke all on private.student_profiles,private.student_profile_history from public,anon,authenticated;
grant select,insert,update on private.student_profiles to pitchside_api;
grant select,insert on private.student_profile_history to pitchside_api;
create policy runtime_student on private.student_profiles to pitchside_api using(true) with check(true);
create policy runtime_student_history on private.student_profile_history to pitchside_api using(true) with check(true);
create trigger live_student before insert or update on private.student_profiles for each row execute function private.guard_live_account_write('user_id');
create function private.clear_closed_student_profile() returns trigger language plpgsql security definer set search_path='' as $$
begin
 delete from private.student_profile_history where user_id=new.id;
 delete from private.student_profiles where user_id=new.id;
 return new;
end $$;
revoke all on function private.clear_closed_student_profile() from public,anon,authenticated,pitchside_api;
create trigger clear_closed_student after update of account_state on public.profiles for each row
 when(new.account_state='closed' and old.account_state is distinct from new.account_state)
 execute function private.clear_closed_student_profile();

create function private.can_read_student_notice(event_id uuid,viewer uuid) returns boolean
language sql stable security definer set search_path='' as $$
 select exists(select 1 from private.outbox e join private.student_profile_history h on h.id=e.resource_id
 join private.student_profiles s on s.user_id=h.user_id join public.profiles p on p.id=h.user_id
 join public.profiles v on v.id=viewer
 where e.id=event_id and e.resource_type='student_profile_change' and e.event_type='student_profile.'||h.action
 and e.actor_id=h.actor_id and viewer=any(e.recipient_ids)
 and p.account_state='active' and p.is_practitioner and p.profession ilike '%student%' and p.verification_status<>'suspended'
 and v.account_state='active' and v.verification_status<>'suspended'
 and (viewer=h.user_id or (h.action='submitted' and private.has_staff_permission(viewer,'verification'))))
$$;
revoke all on function private.can_read_student_notice(uuid,uuid) from public,anon,authenticated,service_role,supabase_auth_admin;
grant execute on function private.can_read_student_notice(uuid,uuid) to pitchside_api;
do $$ declare definition text; begin
 definition:=pg_get_functiondef('public.can_read_notification(uuid)'::regprocedure);
 if position('when o.resource_type=''advert_order''' in definition)=0 then raise exception 'Notification visibility anchor missing'; end if;
 execute replace(definition,'when o.resource_type=''advert_order''','when o.event_type like ''student_profile.%'' or o.resource_type=''student_profile_change'' then private.can_read_student_notice(o.id,n.user_id) when o.resource_type=''advert_order''');
end $$;
