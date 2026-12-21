-- A timestamp watermark cannot prove which paginated or moderated messages were seen.
-- Existing blanket watermarks are retained for export but do not seed receipts.
create table private.message_reads(
 message_id uuid not null references public.messages on delete cascade,
 user_id uuid not null references public.profiles on delete cascade,
 read_at timestamptz not null default clock_timestamp(),
 primary key(user_id,message_id)
);
create index message_reads_message on private.message_reads(message_id);
revoke all on private.message_reads from public,anon,authenticated;
grant select,insert on private.message_reads to pitchside_api;
create trigger live_message_read before insert on private.message_reads
 for each row execute function private.guard_live_account_write('user_id');
create function private.clear_closed_message_reads() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 delete from private.message_reads where user_id=new.id;
 return new;
end $$;
revoke all on function private.clear_closed_message_reads() from public,anon,authenticated;
create trigger closed_message_reads after update of account_state on public.profiles
 for each row when(new.account_state='closed' and old.account_state is distinct from new.account_state)
 execute function private.clear_closed_message_reads();
