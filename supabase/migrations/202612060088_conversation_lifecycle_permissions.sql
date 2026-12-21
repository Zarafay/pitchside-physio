-- Lifecycle requires row locks and only these three mutable fields. Thread
-- participants, job/booking bindings and creation metadata remain immutable.
grant update(state,lifecycle_version,closed_at) on public.conversations to pitchside_api;
