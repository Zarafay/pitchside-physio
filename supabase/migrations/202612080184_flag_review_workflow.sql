alter table private.moderation_flags
 add column assigned_to uuid references public.profiles on delete set null,
 add column due_on date,
 add column version integer not null default 1,
 add column updated_at timestamptz not null default now(),
 add column resolved_by uuid references public.profiles on delete set null;
create index moderation_flags_assignee_queue on private.moderation_flags(assigned_to,state,created_at desc,id desc);
create index moderation_flags_deadline_queue on private.moderation_flags(due_on) where state='open';
