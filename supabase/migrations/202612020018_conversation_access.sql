-- Separate persistent read/mute state from the reason for thread access.
alter table public.conversation_members add column access_kind text not null
  default 'participant' check(access_kind in ('participant','candidate','organisation_staff','support_staff'));

update public.conversation_members m set access_kind=case when
  exists(select 1 from public.quotes q where q.job_id=j.id and q.practitioner_id=m.user_id)
  or exists(select 1 from public.applications a where a.job_id=j.id and a.practitioner_id=m.user_id)
  or exists(select 1 from public.bookings b where b.id=c.booking_id and b.practitioner_id=m.user_id)
  then 'candidate' else 'organisation_staff' end
from public.conversations c join public.jobs j on j.id=c.job_id
where m.conversation_id=c.id and j.organisation_id is not null;

update public.conversation_members m set access_kind='support_staff'
from public.conversations c,public.profiles p
where m.conversation_id=c.id and c.kind='support' and p.id=m.user_id and p.is_admin
  and m.user_id is distinct from (select author_id from public.messages where conversation_id=c.id order by created_at,id limit 1);
