# Conversation history

The message endpoint previously returned the oldest 200 messages. Longer conversations stopped showing recent arrivals in both web and mobile clients. It now opens the newest 50 messages, displayed in chronological order, with explicit Older messages, Newer messages and Latest messages controls.

## API contract

`GET /api/v1/conversations/:id/messages` returns the existing conversation, messages and structured_messages fields plus a nullable `next_cursor`. Pass that cursor as the URL-encoded `before` query parameter to fetch the next older page. A null cursor means there are no older messages visible to this reader. Clients should treat cursors as opaque navigation values, not access grants.

Each request checks current conversation access and filters released messages or the reader's own pending/rejected messages before applying the limit. Cursors include the conversation, UUID and the full six-digit PostgreSQL timestamp. Ordering uses `(created_at, id)` so identical timestamps are deterministic and JavaScript millisecond rounding cannot omit rows. Invalid and cross-conversation cursors return 400; unrelated readers receive 404. Migration 35 adds the matching conversation/time/UUID index.

The shared React hook in `packages/contracts/src/use-conversation.ts` drives both clients. It polls one bounded page, cancels obsolete results on navigation, prevents overlapping requests within a polling cycle and clears displayed data on a failed page request. Older pages keep their cursor while new messages arrive. Latest messages returns to the moving newest page. Sending also returns to the newest page. Mobile polling stops when the route is unfocused or signed out.

## Verification

Five regression scenarios first failed against the former endpoint and then passed against the paginated implementation: newest-page selection; complete traversal of 211 messages with timestamp ties and microseconds; pending/rejected privacy and unrelated-reader denial; cursor validation; and new arrivals without shifting an already opened older page.

Chrome checks on the local website and Expo web renderer verified latest messages 162–211, older messages 112–161, backward/forward navigation and an independently inserted new arrival. The website polled in the arrival, the mobile older page stayed stable, and Latest messages showed it. Both synthetic sessions were signed out and their fixture removed. TypeScript, web production build, Expo lint and local Android/iOS Hermes exports passed. Exported JavaScript is not evidence of a signed native-device test.

The prior 243-test complete-suite checkpoint remains distinct from the targeted regression run recorded in `output/implementation/message-history-verification.json`.

## Remaining messaging work

This change does not complete the entire messaging production audit. Conversation-list scaling, network recovery on real native devices and provider-backed delivery still require further checks. No public deployment or real email was used.

## Message-level reads and notification entry

Migration 36 replaces unread-count inference from `last_read_at` with private per-user, per-message receipts. Opening or fetching a page alone does not mark anything read. `POST /api/v1/conversations/:id/read` accepts up to 50 `message_ids`; it checks current conversation membership and requires each ID to be a released message from another author in that conversation. Duplicate acknowledgements are idempotent. An empty legacy request acknowledges nothing. Read receipts do not suppress an already-created message email.

The web renderer checks visible bubble rectangles against both the chat scroll area and browser viewport while the document is visible and focused. The mobile renderer uses message layouts, scroll offset, viewport height, route focus and application foreground state. At least half a bubble must be visible, or half the viewport for a bubble taller than the viewport. This is a visibility receipt, not a claim that someone understood the content. Unseen pages and offscreen arrivals retain their unread state.

New released-message events carry only `message_id` in addition to existing conversation metadata. Inbox and email links include both IDs. The endpoint's `message` query selects an inclusive history page ending at that message after access/visibility checks. Both clients highlight and scroll to the target; older message moderation therefore remains reachable even beyond the latest page. Historical notifications without the new metadata still open the latest conversation page. Mobile navigation accepts only the explicit UUID-shaped route.

Self-service exports include the user's receipt IDs and timestamps, without other authors' content. Closing an account clears its private receipt history; message/profile deletion also cascades. Anonymous and authenticated Data API roles have no access to the receipt table. The API runtime has select/insert only, and new receipts use the same active-account write guard as other personal state.

Prior blanket timestamps cannot establish which historical messages were actually displayed. Migration 36 deliberately does not backfill receipts from them; existing unread counters can increase until messages are viewed. This preserves uncertainty rather than silently clearing unseen history.

The browser fixture had 212 messages. Five visible web messages became read, the separately opened old notification target became read, then seven newly visible mobile messages became read after scrolling. The remaining 199 stayed unread. Both sessions were signed out; the fixture and its one local email capture were removed. The full-suite and restore checkpoint is recorded in `output/implementation/message-receipts-verification.json`.

Native foreground/layout behavior follows the [React Native AppState API](https://reactnative.dev/docs/appstate) and [ScrollView events](https://reactnative.dev/docs/scrollview); signed-device and network-recovery validation remain pending.

## Reported messages

Web/mobile users can submit private message reports, and independent MFA administrators can review them through web or mobile report screens. See [message reporting](message-reporting.md) for current authority, removal visibility, notification guards and verification scope.
