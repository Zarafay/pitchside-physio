-- PostgreSQL row locking requires UPDATE on at least one column. Grant only
-- the capability hash column and reject all actual updates: capabilities are
-- immutable, single-use records. Redemption/pruning may still lock then delete.
grant update(token_hash) on private.conversation_live_tickets to pitchside_api;
create function private.guard_conversation_live_ticket() returns trigger
language plpgsql set search_path='' as $$
begin
 raise exception 'Live ticket is immutable' using errcode='23514';
end $$;
revoke all on function private.guard_conversation_live_ticket() from public,anon,authenticated,service_role,supabase_auth_admin,pitchside_api;
create trigger conversation_live_ticket_identity before update on private.conversation_live_tickets
 for each row execute function private.guard_conversation_live_ticket();
