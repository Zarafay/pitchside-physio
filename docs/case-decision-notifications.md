# Case decision notices

When an MFA administrator resolves a cancellation case, the committed transition now emits `cancellation.decided`. Dispute and no-show reviews continue to emit `dispute.resolved`. The same decision does not emit both outcome events. Existing booking-cancelled and payer-only refund events describe their separate transitions and remain in place.

Migration 85 stores an immutable private decision receipt keyed by case. It records the booking, category, decision, final database-generated review version, deciding administrator, provisional policy version and local settlement mode. The route locks the booking and case, rechecks the administrator's current account/role under a profile lock, applies the existing evidence and settlement rules, resolves the case, records the decision and emits its notice in one transaction. Concurrent attempts can commit only one decision. A rejected or rolled-back decision must not leave a notification or a refund behind.

The database increments the case review version when status/resolution changes. The receipt and event use the row returned by that update, not the pre-decision version. Fanout and email/push checks require the exact case, booking, resolved version, original audience and current active recipient. Current organisation managers remain eligible only while they retain that membership. An administrator outside the booking parties does not gain a participant notice merely by being an administrator.

Emails state the approved/declined cancellation outcome or the completed booking review. They omit the reporter narrative, administrator resolution text, payment amount and private evidence. The authenticated booking page shows the existing authorised case projection; requester/practitioner notification links use that page on both web and mobile. Previously delivered generic inbox history remains, with resource access checked when the linked page is opened.

This route continues to accept **local simulator** settlements only. Provider-funded cases require verified financial reconciliation and a separate provider settlement workflow; they cannot be marked resolved through this simulated action. The decision email explicitly describes local simulated settlement. No production refund or payment acceptance is claimed.

Historical resolved cases are not backfilled with fresh notices. Legacy `dispute.resolved` events without decision metadata retain their existing generic handling. The verification record is `output/implementation/case-decisions-verification.json`.
