alter table private.push_receipts
 add constraint push_feedback_scope_hash check(source_scope ~ '^[a-f0-9]{64}$'),
 add constraint push_feedback_log_identity check(length(log_group) between 1 and 512 and length(event_id) between 1 and 200);
alter table private.push_feedback_holds
 add constraint push_feedback_hold_identity check(length(queue_arn) between 1 and 512 and length(message_id) between 1 and 200);
