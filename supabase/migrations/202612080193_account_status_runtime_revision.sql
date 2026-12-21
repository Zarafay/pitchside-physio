-- The API already owns verification-status mutations. Its new notice revision
-- must advance in the same transaction; administrator/identity columns stay denied.
grant update(account_status_revision) on public.profiles to pitchside_api;
