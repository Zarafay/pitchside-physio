# Bank payout observations

Positive bank payouts describe money leaving a connected payment account for its bank. Negative payouts represent a debit from the bank to cover a negative provider balance. They may combine several payments and are deliberately separate from the booking transfer ledger. The application does not infer a booking-to-bank-payout allocation.

Migrations 107–108 add private payout hints, current observations, immutable transitions and account-closure retention counts. Signed sandbox Connect callbacks invalidate the cached observation; the worker verifies the platform and immutable connected-account mapping, then retrieves the current payout with an account-scoped GET. Callback payload statuses are never trusted as current state. Unknown mappings retain the minimal hint for later reconciliation.

The observer validates payout identity and immutable amount, currency, creation time, method, destination type and automatic/manual flag. It stores no bank details, raw payout payload, provider failure messages or metadata. A generation and expiring lease prevent delayed requests from overwriting newer observations. Status or arrival changes commit together with history, audit and the notification outbox; unchanged observations create no duplicate event. A provider may correct a previously paid payout to failed.

Pending, in-transit, paid, failed, canceled and arrival-update events notify the owning practitioner. Failed payouts also notify current administrators. In-app, email and push eligibility share current account/revision checks; Supabase notification RLS hides superseded or unauthorized notices. Role removal, practitioner suspension, new callback invalidation and newer observations revoke access to stale notices. Email content stays generic and directs the recipient to authenticated settings.

Own history is paginated and excludes provider/account identifiers. The MFA administrator queue supports status filters and safe status-check recovery. Six failed automatic attempts exhaust a check; up to three administrator retries are revision/generation bound. Recovery only queues another GET: it cannot create, resend or reverse a payout. For positive payouts, paid dates are labeled provider arrival dates and failed/canceled dates are previous estimates. Negative payouts use a neutral provider debit date.

Migration 109 registers the independent five-second observer in both durable worker health and operational incident constraints. The target is seeded before startup, so a worker that never starts can still become overdue. Local worker health verification now checks durable successful observations for all expected tasks, in addition to the process's in-memory counters.

Verification artifacts record actual local Supabase Auth/PostgreSQL, restricted runtime execution, signed synthetic callbacks, intercepted Stripe SDK GETs, Mailpit recipients, API/Supabase privacy, browser navigation, admin denial matrix and isolated backup restore. They do not establish real Stripe account acceptance or signed native-device acceptance. See `output/implementation/bank-payout-verification.json` for final counts and limitations.

Migration 110 adds [missing-callback discovery](bank-payout-discovery.md), bounded administrator restart and exhausted discovery/status-check incidents, including final-attempt lease expiry. Its verification is recorded separately from the initial payout checkpoint above.

Migration 111 accepts signed nonzero payout amounts, preserves their immutable sign, and adds direction-correct web/mobile and notification wording. See [bank debit verification](bank-payout-debits.md).

Still required: explicit offboarding/closed-account provider processing, nonzero closure-retention acceptance and receipt retention, approved operational backlog/recovery policies, whole-suite acceptance after these increments, and real provider plus Android/iOS acceptance. No public deployment, provider mutation, real email or money movement is enabled by these increments.
