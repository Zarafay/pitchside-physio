# Provider dispute balance journal

Migration 45 adds an append-only private journal of signed sandbox dispute balance transactions. Gross, signed fees and net are separate integer minor-unit amounts (`net = amount - fee`). A transaction ID is global: later identical snapshots cannot double-count it, and conflicting financial fields or dispute mappings quarantine the entire new batch for review. Runtime credentials can read and insert journal entries but cannot edit or delete them. Customer Data API roles have no access.

Signed `charge.dispute.funds_withdrawn` and `charge.dispute.funds_reinstated` callbacks now join the existing dispute snapshots. Only minimal balance fields are retained; descriptions, arbitrary metadata, billing data and fee-detail text are discarded. The adapter still rejects live-mode and connected-account events. It requires the mapped payment and recorded capture. No Stripe API requests or real money movements are performed locally.

Validation rejects unsafe integers, incorrect arithmetic, duplicate IDs within a snapshot, invalid source/type/category/direction and oversized or absent funds-event evidence. Different settlement currencies remain separate recorded facts and raise a persistent conversion-review flag. No exchange rate is guessed. Availability is labelled as its status when first observed, not current liquidity. A stale dispute snapshot can add previously unseen financial facts without regressing the current status or deadline.

Historical minimized inbox receipts have projection version 1. A correctly signed replay whose old projection fingerprint matches can enrich them to version 2 and reprocess previously ignored/processed/pending supported dispute events. Existing review receipts retain their status and error. Subsequent conflicting event-ID reuse is rejected. This is replay support, not automatic retrieval of missing provider history.

Current MFA administrators can open a case's journal through `/api/v1/admin/cases/:id/provider-balances`. The response has complete per-currency recorded totals and 25-row cursor pages scoped to the case/filter/search. Gross, fees and net use exact integer strings. Web display formats EUR in cents; other currencies explicitly show minor units. The view explains incomplete evidence, historical availability and independent financial holds. Neither a won dispute nor a zero journal net resolves the service case or releases practitioner funds.

Each newly committed withdrawal or reinstatement emits a separate administrator inbox/email event. These are historical financial facts; a later reversal does not make the original withdrawal notification false. Recipient access is checked at fanout and immediately before SMTP. Transaction rollback prevents orphan journal entries or notifications. All email evidence uses local capture.

## Remaining release work

This journal is not full provider/account reconciliation. Scheduled API retrieval, missing-event detection, completeness checkpoints, account/Connect settlement matching, evidence submission and reviewed hold-resolution policy remain outstanding. Local [deadline reminders and overdue alerts](provider-dispute-deadlines.md) now track the latest signed snapshot; they do not prove the provider account is current. Production Stripe, email and push delivery require account-backed validation. No production-readiness or external-delivery claim is made.

Verification evidence is maintained in `output/implementation/provider-balances-verification.json`; historical provider-dispute evidence remains separately recorded.

Primary references: [Stripe dispute object](https://docs.stripe.com/api/disputes/object), [balance transaction object](https://docs.stripe.com/api/balance_transactions/object), [balance transaction types](https://docs.stripe.com/reports/balance-transaction-types), [reporting categories](https://docs.stripe.com/reports/reporting-categories), [webhook ordering](https://docs.stripe.com/webhooks).

Provider event recovery now imports authenticated platform sandbox event snapshots through the same inbox, with separate API/webhook provenance. This is bounded event-window recovery, not complete account/object reconciliation. See [provider event recovery](provider-event-recovery.md).
