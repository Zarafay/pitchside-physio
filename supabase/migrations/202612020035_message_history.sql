-- Deterministic keyset pagination retains microsecond precision and UUID ties.
create index messages_thread_history on public.messages(conversation_id,created_at desc,id desc);
