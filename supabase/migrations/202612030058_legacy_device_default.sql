-- Unbound legacy fixtures/imports stay off until a native installation opts in.
alter table private.device_tokens alter column enabled set default false;
