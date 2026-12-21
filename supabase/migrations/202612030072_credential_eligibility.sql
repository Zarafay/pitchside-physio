-- Private transition memory, not an authority to bypass live booking checks.
create table private.credential_eligibility_state (
 user_id uuid primary key references public.profiles on delete cascade,
 valid_kinds text[] not null,
 ever_valid_kinds text[] not null,
 revision integer not null default 1 check(revision>0),
 policy_version text not null,
 changed_at timestamptz not null default clock_timestamp(),
 check(valid_kinds <@ array['qualification','insurance']::text[]),
 check(ever_valid_kinds <@ array['qualification','insurance']::text[]),
 check(valid_kinds <@ ever_valid_kinds)
);
revoke all on private.credential_eligibility_state from public,anon,authenticated;
grant select,insert on private.credential_eligibility_state to pitchside_api;
grant update(valid_kinds,ever_valid_kinds,revision,policy_version,changed_at) on private.credential_eligibility_state to pitchside_api;
create trigger live_credential_eligibility before insert on private.credential_eligibility_state
 for each row execute function private.guard_live_account_write('user_id');
-- Establish a silent baseline. Expired approved evidence establishes prior
-- approval of a kind, without treating it as current evidence.
insert into private.credential_eligibility_state(user_id,valid_kinds,ever_valid_kinds,policy_version)
select p.id,
 coalesce(array_agg(distinct c.kind order by c.kind) filter(where c.status='approved' and (c.expires_at is null or c.expires_at>=(clock_timestamp() at time zone 'Europe/Dublin')::date)),'{}'),
 coalesce(array_agg(distinct c.kind order by c.kind) filter(where c.id is not null),'{}'),
 'draft-required-evidence-v1'
from public.profiles p left join public.credentials c on c.user_id=p.id
 and c.kind in ('qualification','insurance') and c.status in ('approved','expired')
 and (c.storage_path is null or exists(select 1 from private.document_scans ds where ds.credential_id=c.id and ds.storage_path=c.storage_path and ds.status='clean'))
where p.account_state='active' and p.is_practitioner group by p.id;
create function private.clear_closed_credential_eligibility() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 delete from private.credential_eligibility_state where user_id=new.id;
 return new;
end $$;
revoke all on function private.clear_closed_credential_eligibility() from public,anon,authenticated,pitchside_api;
create trigger closed_credential_eligibility after update of account_state on public.profiles
 for each row when(new.account_state='closed' and old.account_state is distinct from new.account_state)
 execute function private.clear_closed_credential_eligibility();
