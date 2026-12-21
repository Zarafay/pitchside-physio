# Transfer callback and reversal reconciliation

Migrations 105–106 extend the platform Stripe event inbox with signed transfer creation/update/reversal observations. These events use the existing raw-body signature verification, minimized durable receipts and provider recovery cursor. The configured platform is bound to each transfer receipt and cannot subsequently change. Legacy ignored receipts can be upgraded only by an authenticated replay matching their old fingerprint. Unrelated platform transfers remain ignored.

The processor locks the original booking and transfer, then checks the original instruction ID, booking metadata, platform, provider transfer ID, destination, source charge, amount, currency and transfer group. A never-dispatched or cancelled instruction cannot be settled by a callback. Unknown mappings retry within the existing bounded event policy and then require review. Mismatched evidence is quarantined. A valid creation callback can resolve an uncertain POST result; its committed state fences a late POST response.

Stripe reports cumulative reversed amounts. The local total only increases, so old creation or partial-reversal snapshots cannot restore a release. Each increase writes an immutable private adjustment for the observed delta; the receipt refers to the original signed/recovered event or MFA administrator reconciliation. It is an aggregate observation, not an invented individual Stripe reversal ID. No reversal command is sent by this feature. A partial reversal keeps the refund reservation; full reversal permits the existing refund-review flow subject to its other checks. The original active instruction still prevents replacement transfers.

Reversal updates, adjustment, booking review status, audit and notification commit together. Practitioner/admin notices explicitly concern the connected-account transfer. They do not assert customer refund or bank payout. Old submitted/partial-reversal notices lose eligibility when the current instruction revision changes. Notification API, deep links, Supabase reads, email and push use the same current recipient/revision guard.

Web/mobile admin queues show reversal amounts and a dedicated filter. Own booking/earnings views and account exports include safe reversal summaries, without provider account/transfer/charge identifiers. Other booking participants do not receive that private summary. Account closure declares retained financial reversal records.

Verification uses signed local fixtures, restricted runtime database access, Mailpit and offline provider adapters. Actual Stripe sandbox acceptance, provider bank-payout lifecycle, connected-account offboarding and native-device acceptance remain open. No external money or email is sent.

Contracts: [Stripe transfer object](https://docs.stripe.com/api/transfers/object) defines partial versus full reversal; [event types](https://docs.stripe.com/api/events/types) defines the platform transfer events.
