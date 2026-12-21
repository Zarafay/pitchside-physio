# Administrator account records

In **Admin console → Users & clubs**, open an account's history. Requests, bookings and verification evidence now have independent search/filter controls and 25-record pages with First, Previous and Next navigation. The previous response silently stopped at 25 records per section; the replacement lets an administrator traverse the full matching set. Only the selected section is loaded. Opening another account starts a fresh history view, and closing the panel removes it from the page.

## Scope and access

Requests are records posted by that account, including retained closed or removed listings. Bookings include requester, practitioner or payer participation, once per booking even if the person has more than one responsibility. Participation flags explain why each booking appears. Current club memberships are shown separately; they are not presented as a complete history of past membership or role changes. The audit queue remains the separate operational record of those changes.

This panel covers those three record categories, not every table containing personal data. Reviews, conversations, financial ledger, privacy cases and security/audit operations retain their own screens and access rules. The account export is a separate holder-authorized feature. History does not grant new management, payment, completion or document-download authority.

Every API request first requires a live MFA-verified administrator. Account IDs and section/filter inputs are validated; account identity is a bound SQL value. Missing accounts return 404 only after authorization. Suspended accounts remain reviewable by administrators. Responses omit storage paths, internal credential review notes and counterparty identity fields not required by this panel.

Evidence that was approved but has passed its Irish expiry date appears as expired even before the expiry scheduler updates its stored status. Today is inclusive, and an approval without an expiry date remains in the approved filter. The response keeps the stored review status separately; reading history does not mutate it. This expiry display is not a new eligibility or document-integrity decision.

## API and consistency

`GET /api/v1/admin/users/:id/history` now accepts `section=jobs|bookings|credentials` (default `jobs`), `q`, `filter`, and either `after` or `before`. It returns one page in `items`, section totals in `counts`, filtered `total`, current `organisations`, account/section identifiers and paging cursors. This intentionally replaces the unreleased local response containing three truncated arrays; the bundled web client and integration checks were updated together.

The shared page reader also serves the ten operational admin queues. It orders records by exact PostgreSQL microsecond timestamps plus unique IDs. Cursors bind to the account, section, search and filter, and cannot be reused across scopes. A read-only repeatable-read transaction covers existence, counts, memberships and page selection. This is one response's snapshot, not a frozen snapshot across the entire browsing session.

Removing a prior record or the boundary record does not move the next page. Newer arrivals appear through Refresh or First page. If records disappear from the last page, the API signals a reset and the client returns to the first page. Changed sections/filters reset the cursor; stale responses are ignored. Search treats SQL wildcard characters as literal text.

Migration 40 adds five indexes for account-owned requests, each booking participation field and credential history. Exact totals and substring search still require realistic production query/load validation. No production capacity guarantee follows from these fixtures.

## Verification

Synthetic fixtures contain 53 requests, bookings and credential records, with equal timestamps separated at microsecond precision. Tests compare every paged ID with the database's ordered set, check reverse navigation, overlapping requester/payer participation, account/section-bound cursors, literal search, missing/malformed accounts, MFA rejection, private-field omission, suspended-account review, record removal/new arrival and empty-page recovery. These historical snapshots do not claim to have completed a real payment lifecycle.

Chrome checks verified request pages beyond 50 records, reverse navigation, literal search, the 27-booking payer subset and its second page, evidence filters, last-page removal followed by automatic recovery to 50 records, and isolation when switching to another account. At phone width, viewport and document widths both measured 390px. The session signed out, viewport was restored, the temporary tab closed and the fixture plus its single exact local email capture were removed.

A final expiry check also verified that an approved-but-expired record appears in Expired, is excluded from Approved, and explains that its Irish expiry date has passed. Only that disposable row was briefly locked to hold the before-scheduler state; the lock was released and the second session, fixture and one additional local capture were cleaned up.

Verification consists of a 279-test full run before the final expiry refinement, followed by 26 passing targeted tests (including eight history scenarios) on the final code. The expiry boundary query runs inside a rolled-back fixture transaction to avoid a background-scheduler race. TypeScript, web build and clean migration-40 restore pass.

The final result and follow-up validation are recorded in `output/implementation/admin-history-verification.json`. All work remains local; signed-device tests, live providers and independent security/accessibility/load review remain separate release gates.
