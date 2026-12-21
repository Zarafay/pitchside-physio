# Administrative review queues

The local admin console loads the selected operational queue in pages of 25. Payouts, completion reviews, payment attempts, provider events, message moderation, cases, notification deliveries, outbox failures, review moderation and audit records have independent search, filters and navigation. The tab badges report current default-filter totals, not the number of rows loaded in the browser.

## Access and data boundary

`GET /api/v1/admin/queues/:queue` requires an active administrator with a current verified MFA factor and AAL2 session before parsing the requested queue. SQL sources and filters are fixed server-side. Responses select only the fields needed by the existing console; private event payloads, audit detail and SMTP recipient/content snapshots are omitted. The read endpoints do not grant any new mutation capability. Review, payout and recovery actions retain their existing authorization and lifecycle checks.

`GET /api/v1/admin` now returns queue counts. This deliberately changes the unreleased local aggregate response; the bundled web client was updated with it. The legacy `/api/v1/admin/users` endpoint redirects to the existing paginated `/api/v1/admin/directory`, preserving query parameters. The directory includes accounts and organisations by default. External clients must use the directory's documented filters and response shape; this is not backwards-compatible with the former users array.

## Navigation under concurrent review

Pages use a timestamp plus unique record ID, retaining PostgreSQL's six-digit fractional-second precision. Provider event text IDs use a consistent C collation. Opaque cursors are bound to the queue, filter and search. They are validated input, not authorization credentials or durable snapshots. Unsupported filters, malformed cursors and simultaneous forward/backward cursors are rejected.

Rows and totals for one response share a read-only repeatable-read transaction. Between requests, queues remain live: another administrator can review an item or new work can arrive. Removing an earlier record or the cursor anchor does not shift the next page. Previous page reverses the traversal while retaining the normal display order. An empty cursor page returns a reset signal; the client returns to the first page. Refresh or First page discovers newly arrived work preceding the current boundary. Rapid tab changes discard stale responses.

Payments and audit show newest records first; other queues show oldest first. Search treats percent, underscore and backslash literally. Message/review queues contain pending moderation only. Outbox contains unresolved failures; delivery defaults show failed or uncertain acceptance. Changing a filter resets its cursor. Clearing a queue does not erase its audit history.

## Verification and limits

The focused suite walks all ten queues beyond 100 records, including equal timestamps at microsecond precision and a long provider ID. It checks forward/backward navigation, access denial, search/cursor validation, minimal projection, current totals, deletion of an earlier row and cursor anchor, last-page recovery, and resolution of a case beyond the former limit. High-cardinality fixtures are synthetic database records, not evidence that their simulated bookings went through real payment lifecycles.

Chrome verification used a disposable MFA administrator: 111 pending messages were traversed in both directions, the last 11 were rejected through the console, and the remaining 100 automatically returned to the first page. Literal case search returned one matching record; the resolved filter showed a clear empty state. Failed-delivery filters and provider-event navigation were checked. At a 390px viewport, the document width remained 390px. The administrator signed out, temporary tab closed, fixtures removed and 12 exact local email captures cleaned up.

Migration 39 adds eleven supporting indexes. The restore verifier checks that those indexes survive a local database restore. This does not establish production throughput: exact counts and substring searches still inspect matching sets and need realistic load tests, query-plan tuning and production capacity measurements.

The subsequent account-history increment removes the 25-record cutoff in requests, bookings and credentials; see `docs/admin-account-history.md` for its separate scope and verification. Other admin directories have separate numbered pagination with bounded page numbers. Financial CSV export retains its explicit row limit. This does not claim that every administrative export or history is unlimited. Independent security review, signed native devices and live provider delivery remain release gates. No cloud deployment, provider upload, real payment or external email is enabled.

Current verification results are recorded in `output/implementation/admin-queues-verification.json`.

## Fixture cleanup with the live worker

The local API continues running its notification worker during integration tests. Queue-fixture cleanup therefore takes row locks on its own outbox records inside the same transaction that removes dependent notifications, deliveries and events. Removing child rows before locking the events can race with fanout and fail the outbox foreign key even when every queue assertion passes. Fixture scope includes the synthetic users' own security events and their recipient notifications. This is test isolation; it does not disable production constraints or pause the worker.

The correction is exercised by `tests/admin-queues.test.ts`. Its focused evidence and superseding aggregate run are recorded in `output/implementation/provider-balances-verification.json`; the first failed aggregate run is retained rather than counted as a clean pass.
