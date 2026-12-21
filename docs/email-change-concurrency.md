# Pending email changes and concurrent confirmations

The first real local Auth/API test of simultaneous email confirmations failed: both different-mailbox responses returned HTTP 200 with `complete: false`. A second test submitted the same current-mailbox code twice concurrently and received two HTTP 200 responses. These observations were not covered by the earlier sequential confirmation/replay tests. The initial report is retained at `.local/email-concurrency-initial.json` (17 passed, 2 failed).

The application now takes a PostgreSQL transaction advisory lock scoped to the account before a request/resend or confirmation calls Auth. A concurrent application operation receives HTTP 409 with a retry instruction. Reads and unrelated accounts continue. The server rereads Auth identity after acquiring the lock; the request uses the caller's authenticated token, and confirmation still selects its mailbox server-side. The same lock key is visible to all API processes sharing the database. It does not hold an Auth user row lock while calling the Auth service. A try-lock avoids queueing application connections behind the competing provider call. The transaction releases the lock on success or failure, before the HTTP success response is sent.

A blocked confirmation can be retried with the latest code after the other operation finishes. If both different-mailbox submissions already ran sequentially, both may succeed immediately. Submitting the same code twice must produce only one success. A new pending address after either first confirmation resets the workflow: the unused old code is rejected and both fresh mailbox codes are required before identity changes. The supersession tests advance only the disposable user's resend timestamp by two minutes, leaving the previous codes inside their normal expiry window.

## Scope and limitations

These protections cover `/api/v1/me/email/request` and `/api/v1/me/email/verify`. They do not serialize direct requests to Supabase Auth or trusted Auth-administrator operations. The existing database trigger still synchronizes committed identity changes and their outbox/audit records; it does not certify the provider's pending-token concurrency behavior. A production solution must address or validate direct-provider concurrency separately. No hosted Auth configuration has been altered.

Explicit pending-change cancellation, concurrent request-versus-confirm lifecycle acceptance, a durable former-address completion notice, SMTP-start races and native-device completion remain open. This change does not claim a completed identity-notification contract.

## Verification

The focused suite passed **20/20**: both confirmation orders, password/MFA and account access checks, expiry/resend, supersession after either mailbox confirmation, two concurrent distinct codes, duplicate concurrent submission and an independently held database lock. That last test confirms both mutation routes reject contention, reads remain available, another account can request codes, no mail is generated for the blocked request, and retry works after releasing the database lock. The failure report is preserved separately from passing evidence. Full regression passed **734/734 across 57 files**, and API/shared/web/mobile TypeScript checks passed. Exact reports and clean-baseline evidence are recorded in `output/implementation/email-concurrency-verification.json`.

The web/mobile controls were unchanged in this follow-up; earlier browser validation remains separately scoped in [email settings](email-settings.md). No new migration is required.

## Provider sources

- [Supabase Auth update handler](https://github.com/supabase/auth/blob/master/internal/api/user.go) and [mail handler](https://github.com/supabase/auth/blob/master/internal/api/mail.go) describe request and resend processing.
- [Supabase Auth verification handler](https://github.com/supabase/auth/blob/master/internal/api/verify.go) describes partial and final confirmation. The tests above use the installed local Auth service; current upstream source is supporting context, not proof of the installed version's concurrency behavior.
