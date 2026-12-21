alter table public.cases alter column reporter_id drop not null;
alter table public.cases add column source text not null default 'user' check(source in ('user','provider'));
alter table public.cases add constraint case_reporter_source check(
  (source='user' and reporter_id is not null) or (source='provider' and reporter_id is null)
);
