create table private.runtime_identity (
  singleton boolean primary key default true check(singleton),
  project_key text not null check(project_key='pitchside-physio-local-v1')
);
insert into private.runtime_identity(project_key) values('pitchside-physio-local-v1');
revoke all on private.runtime_identity from public,anon,authenticated;
