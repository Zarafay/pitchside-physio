# Email destination at the durable send boundary

A deterministic local reproduction changed the verified Auth email after the worker's initial recipient read but before its durable send marker. The old implementation sent the ordinary notification to the stale address. It also missed suppression on the replacement mailbox and used the stale destination in the SES request/attempt journal. All three reproduction tests failed; `.local/email-destination-reproduction.json` retains that evidence.

Ordinary account deliveries now lock and reread the profile inside the transaction that records the send start. The current destination, preferences and shared access/suppression guards are checked there. The transport request, SMTP snapshot and SES attempt journal use the same fresh address. Auth's identity trigger updates that same profile row, so a committed identity change is seen before the send marker; an uncommitted change must finish before the worker can authorize its destination. An expired delivery claim still cannot start SMTP after a lock wait.

This transaction ends before provider IO. An already-started attempt retains its original destination and evidence if identity changes during the provider call; it is not silently rewritten or resent. This is a durable-start ordering guarantee, not recall of mail already handed to a provider or universal serialization of every business-resource change.

Captured invitation, closure-receipt and former-address security destinations retain their dedicated semantics. In particular, a former-address security notice must not be redirected to the new profile address, and a closure receipt must not be sent to an anonymized profile address.

## Restricted runtime correction

An additional test using the actual `pitchside_api` connection exposed a permission gap in former-address receipt locking: the table was intentionally read-only, but PostgreSQL requires an UPDATE privilege for row locking. Earlier admin-driven capture tests did not prove this restricted path. See [PostgreSQL SELECT privileges](https://www.postgresql.org/docs/current/sql-select.html).

Migration 70 adds the narrow `private.lock_former_email_notice(event_id,user_id)` security-definer function. It checks the receipt/event/recipient relation and locks that receipt without granting destination-edit privileges to runtime. Browser roles cannot execute it. The application still checks database time after a lock wait. The new acceptance test lets only the running API worker claim and send a due former-address delivery, then verifies its exact local SMTP capture. No administrative delivery helper runs in that acceptance path.

## Verification and limits

The focused boundary run passed **23/23**: six ordinary-destination tests and seventeen former-address tests. They cover actual Auth mutation, exact local capture, suppression on the new mailbox, matching SES destination evidence, an independently held identity transaction, expired-claim fencing, immutable already-started attempts, restricted receipt locking and real local API-worker sending. API/shared/web/mobile TypeScript checks passed. The populated migration-70 restore also checks the restricted lock function definition alongside retained receipt/delivery evidence and existing closure/expiry guards.

The first complete run passed 756 tests and failed one cancellation-phase capture assertion. That test checked after three worker batches without waiting for a delivery owned by the concurrent background worker; its failure did not record the delivery status. It now uses the existing bounded helper that requires committed acceptance and an exact SMTP capture before advancing the phase. The affected three-file rerun passed 42/42. Production cancellation behavior was unchanged.

Final full regression passed **757/757 across 59 files**. Exact evidence and clean-baseline checks are recorded in `output/implementation/email-destination-verification.json`. No client UI, hosted setting, real provider delivery or public deployment was changed. Complete native/live-provider journeys, pending-change cancellation and request/confirmation concurrency, direct-Auth pending-token behavior and final retention acceptance remain open.
