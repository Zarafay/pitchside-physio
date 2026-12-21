# Provider evidence deadline alerts

The local scheduler reads the response deadline from the latest verified provider dispute snapshot. It never derives an evidence deadline from the fixture date. Only `needs_response`, `warning_needs_response` and `appeal_needs_response` are actionable. Under-review and terminal provider states suppress further action reminders.

Provisional policy uses 72-hour and 24-hour urgency windows. At or after the stored deadline, an overdue alert asks an administrator to check current provider status and available actions. It does not mark the dispute lost, decide a service case, refund a customer or release practitioner funds. These timings are configurable development policy, not approved launch rules.

A durable receipt is keyed by dispute ID, current revision, urgency phase and deadline-policy version. A delayed worker emits only the current window, not every missed reminder. Changed signed status/deadline revisions supersede old messages; a reopened response request can generate fresh reminders. No receipt is consumed when there are no active administrators. A missing deadline is shown explicitly in the administrator queue rather than guessed.

Candidate selection excludes already-receipted rows before its 100-record limit and uses ordered `FOR UPDATE SKIP LOCKED` on dispute rows. It runs in its own transaction before the broader maintenance cycle and never takes a booking or payment-attempt lock after a dispute lock. The receipt and outbox intent commit together. Competing schedulers cannot create duplicate intents.

Both fanout and SMTP preflight recheck current administrator access, exact dispute/case mapping, revision, deadline, policy and current urgency. A reminder that becomes obsolete through submission, closure, deadline correction or elapsed time is suppressed. Delivered notices remain history; their link opens current private case data. Reminder emails contain the Irish deadline and a private case link, without customer evidence or financial details.

The MFA administrator Cases queue adds filters for evidence due within 72 hours, deadline passed and response requested with a missing deadline. Its state is computed from database time on each read, independently of scheduler progress. Search also accepts the provider dispute ID. The case explains that its provider snapshot may require verification in the provider dashboard.

## Verification and remaining scope

`tests/provider-dispute-deadlines.test.ts` covers boundaries, deduplication, version/state/access guards, missed-window catch-up, no-admin recovery, concurrency, locked rows, more-than-100-record progress, outbox rollback, live admin filters, local SMTP, claimed-email suppression and real restricted-runtime permissions. UI and aggregate evidence are recorded separately in `output/implementation/provider-dispute-deadlines-verification.json`.

This is deadline tracking and alerting, not evidence submission or proof of the provider's current account state. Account-backed retrieval/recovery, evidence upload/submission, full financial reconciliation, reviewed hold resolution and production email/push delivery remain release work. No public deployment or real provider operation is performed.

References: [Stripe dispute object](https://docs.stripe.com/api/disputes/object), [responding to disputes](https://docs.stripe.com/disputes/responding).

Provider event recovery now imports authenticated platform sandbox event snapshots through the same inbox, with separate API/webhook provenance. This is bounded event-window recovery, not complete account/object reconciliation. See [provider event recovery](provider-event-recovery.md).
