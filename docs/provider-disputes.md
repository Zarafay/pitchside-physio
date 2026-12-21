# Provider dispute observations

The local Stripe sandbox adapter now accepts signed `charge.dispute.created`, `charge.dispute.updated` and `charge.dispute.closed` snapshots. This is the observation, review-hold and administrator-notification portion of chargeback handling. It is not complete provider settlement or a production payment integration.

## Data and authority

The webhook retains provider dispute/charge/payment-intent IDs, status, reported amount/currency and evidence deadline. Card details, customer evidence, arbitrary metadata and client secrets are discarded. Live-mode and connected-account events remain rejected by this local adapter. A mapped platform test PaymentIntent and matching capture receipt are required before creating the dispute case. Unknown mappings defer to bounded reconciliation review.

Migration 44 stores the current private dispute projection, revision, source event, evidence deadline and unique service-case mapping. Signed minimized events remain in the existing durable inbox. Direct anon/authenticated access to this private table is denied; the restricted API role has explicit grants. Only current MFA administrators may read the enriched case queue. There is no public evidence upload or dispute-decision endpoint.

## Holds and event ordering

The provider worker locks the booking before its payment attempt, matching payment preparation. This avoids a booking/attempt lock inversion. Duplicate deliveries and distinct event IDs describing the same snapshot do not duplicate a case, revision or notification. Older snapshots cannot overwrite newer state. Ambiguous same-second changes and incompatible terminal transitions require review. Explicit later appeal of a lost dispute and escalation of a closed warning are tracked.

A dispute arriving before its capture receipt immediately puts the mapped attempt into review and holds unpaid-out settlement while deferring the observation. A later capture cannot automatically fulfil that reservation. A known dispute moves confirmed cover into disputed review, preserves its scheduled times, and pauses an unreleased payout. A payout already marked paid remains recorded as paid: this workflow does not invent a recovery.

The reported dispute amount can differ from the original capture. It remains a provider-reported observation, not a refund or ledger balance adjustment. A provider `won`, `lost`, `warning_closed` or `prevented` status does not close the platform service case, release a payout, cancel cover, or create a financial ledger entry.

## Administrator experience and notifications

The existing paginated case queue shows provider status, reported amount and Ireland-time evidence deadline. Inbox/email links filter to the exact case. Simulator settlement actions remain unavailable for provider-funded cases. Open/update and close notifications recheck active administrator status, exact dispute revision and current phase at fanout and immediately before SMTP. Previously delivered history remains historical; its link opens current case data.

Both catalog events are annotated `partial_local`. In particular, the original `chargeback.closed` catalog requirement for ledger reconciliation remains outstanding; receiving a provider closure snapshot does not satisfy that requirement.

## Verification

`tests/provider-disputes.test.ts` covers signature minimization, duplicate and out-of-order snapshots, missing capture holds, conflicting mappings/order, appeal observations, prior paid payout preservation, admin/MFA and private-table boundaries, local SMTP, stale claimed email, transaction rollback, restricted runtime grants and booking-before-attempt lock ordering. Test results are recorded in `output/implementation/provider-disputes-verification.json`.

Chrome QA used a synthetic MFA administrator to follow an opened notification to the exact case, inspect amount/deadline, observe a signed closed/won update, follow the closed notification, and sign out. Four expected dispute emails matched local SMTP captures. A full local dump/restore preserved the populated dispute projection and two supporting indexes. Exact QA accounts, data and captures were removed.

## Still required

Account-backed Stripe sandbox validation; complete provider/account settlement reconciliation beyond the recorded [balance journal](provider-balances.md); evidence submission; scheduled provider retrieval/recovery; reviewed resolution of financial holds; Connect transfers/payouts; customer-facing case policy and notices; production mail/push; independent operational/security checks. No real provider requests, money movements or public deployment were performed.

Primary references: [Stripe dispute object](https://docs.stripe.com/api/disputes/object), [Stripe webhook delivery and event ordering](https://docs.stripe.com/webhooks), [Stripe event types](https://docs.stripe.com/api/events/types).

Signed funds-withdrawn/reinstated evidence, immutable gross/fee/net entries, legacy replay enrichment and the administrator journal are described in [provider balances](provider-balances.md). The observation checkpoint above is historical; later whole-suite evidence is recorded by the balance and deadline increments.

Versioned evidence deadline reminders, overdue alerts and current administrator filters are now described in [provider dispute deadlines](provider-dispute-deadlines.md). Provider evidence submission and live snapshot retrieval remain separate work.

Provider event recovery now imports authenticated platform sandbox event snapshots through the same inbox, with separate API/webhook provenance. This is bounded event-window recovery, not complete account/object reconciliation. See [provider event recovery](provider-event-recovery.md).
