# Managed advert refund review

Finance staff with a current verified MFA session can reconcile a held **existing** advert refund from the payment detail page on web or mobile. The command takes an immutable provider event reference, the execution revision and a decision reason. It retrieves the event and current refund from the original platform account; it never creates a new provider refund.

The reviewed amount, currency, original payment, instruction, account and refund identity must agree across the stored evidence and both provider reads. An unbound execution additionally requires the original `refund.created` event with the instruction's original idempotency key inside its creation window. Unknown identities, newer events, a changed revision, missing proof or a provider outage preserve the hold. A successful refund ledger cannot be erased by later failed/canceled evidence.

The final transaction rechecks staff authority and the complete observed event snapshot. Migration 134 records an immutable decision, including original execution/event states, and releases only reviewed holds. A deferred constraint requires verified settlement to complete in the same transaction. An identical command can be replayed without another provider read; a reused command with different details is rejected. Runtime writes cannot bypass the review receipt to release review states.

Finance receives `finance.advert_refund_review_resolved`; the original payer receives the existing current-phase refund update. Current permissions are checked at notification read/delivery time, and obsolete hold notices are suppressed. The payer's account export includes a minimal receipt (ID, order, instruction, outcome and time), excluding staff reasons, session IDs and raw provider evidence. Retained financial records and populated backup verification include the review receipts and guards.

The provider adapter is disabled by default via `STRIPE_ADVERT_REFUND_REVIEW_ENABLED=false`. Local verification uses synthetic accounts, injected provider responses, intercepted SDK transport and captured SMTP. No actual refund or external email is sent. JavaScript exports are not physical Android/iOS acceptance.

This workflow covers refunds with an existing authorized instruction. Unmanaged external refunds and new instructions for closed payer accounts still require separate remediation. Identity/amount contradictions need investigation rather than an override. Record/cancel/dispatch/refresh screen journeys are now verified locally in [refund controls](advert-refund-actions.md). Actual provider validation, native-device testing, retention approval and wider release gates remain open.

The selected original event must still be retrievable from the provider. If it is unavailable, the hold remains; this workflow does not substitute a current refund object for missing original creation proof. Long-term recovery for unavailable original events remains open.

Local evidence: [verification record](../output/implementation/advert-refund-review-verification.json). The 90 selected financial checks and 85 navigation/session checks are incremental evidence, not a whole-product release regression. The populated migration-134 restore and enabled desktop/Expo-web journeys are recorded separately in that report.
