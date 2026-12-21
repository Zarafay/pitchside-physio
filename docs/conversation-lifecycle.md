# Conversation closure and reopening

This is a local implementation of provisional policy `draft-conversation-lifecycle-v1`. The brief specifies booking completion, but does not prescribe automatic chat closure. No booking, payment, review, or support-case outcome is inferred from closing a conversation. There is no automatic closure timer.

## Authority and behaviour

- A current support-conversation participant can close or reopen that conversation.
- For fixture and ongoing-role conversations, the current personal request owner or organisation owner/manager can close only after the opportunity is filled, closed, or expired.
- Booking conversations can close only when the booking is completed or cancelled and there is no unresolved review. The current request manager must issue the close command.
- Any participant who still has access can reopen a closed conversation to follow up. Administrator status alone does not grant access to another person's fixture or booking chat.
- Authorised users retain history after closure. The web and mobile composers are hidden and the API/database reject new messages. Moderators may reject pending messages while closed; releasing them requires reopening first.
- An exact retry of an already accepted message returns its existing receipt, even after closure; it does not send the message again.

The UI presents Close/Reopen in the conversation, explains unavailable closure, retains integrated Back navigation, and exposes the current state in the thread list. This policy remains subject to business approval before launch.

## Consistency and notifications

`POST /api/v1/conversations/:id/state` requires an authenticated current participant, an action, and `expected_version`. Resource, conversation, and account locks serialize changes with booking state, membership changes, sends, and moderation. The command commits state, an immutable transition receipt, an audit record, and one event in the same transaction.

A repeat by the same actor/action/version returns the current conversation rather than reapplying an old transition. Conflicting or stale commands return 409. Current access is rechecked even for retries.

`conversation.closed` and `conversation.reopened` notices require the original recipient, current access, active account, exact current lifecycle version/state, and a transition receipt bound to the actor. Email copy contains no message text, venue, private narrative, or other participant name. Links resolve to authenticated conversation history on web and app.

Released-message events bind the actual released message, conversation kind, and lifecycle version. Missing message IDs, malformed versions, and mismatched kinds/resources are suppressed at fanout and delivery. Older events without a version are accepted only against an open version-one conversation; reopening never revives their eligibility. Notices already delivered cannot be recalled.

## Database boundary

Migration 87 adds conversation state/version and immutable `private.conversation_transitions`, plus a trigger preventing insert/release into closed conversations. Migration 88 grants runtime UPDATE only for state, lifecycle_version, and closed_at, which also enables the required row lock. It does not grant mutation of thread bindings or creation metadata. The separate migration records the permission fix explicitly.

Tests use the actual restricted runtime login and assert `current_user` before allowed reads and denied mutations. A failed `SET ROLE` from an administrative connection is not evidence that a target SQL operation was denied.

## Verification boundaries

See `output/implementation/conversation-lifecycle-verification.json` for commands, results and baseline. Local API tests cover role denials, state/version retries, pending moderation, stale notifications, exact SMTP captures, access revocation, send/close contention, and transaction rollback. Web and Expo-web interaction evidence covers close, retained history, reopen and Back. JavaScript bundle export is not native device acceptance. Live email/push delivery, full maintained regression, native acceptance and final policy approval remain release gates. Nothing has been deployed.
