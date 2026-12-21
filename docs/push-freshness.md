# Push notification freshness

Push now has a durable expiry measured from the original business event. The previous fixed provider TTL started only when SNS received Publish, so a delayed worker could send an old notification as though it were new. Planning and dispatch now reject expired intents, and SNS receives only the remaining lifetime.

## Policy and immutable binding

Migration 64 adds a private singleton policy with a provisional default maximum age of 300 seconds, bounded from 60 to 3,600 seconds. Trusted database operations can change the policy and version for future intents. The application runtime and public roles cannot edit it. The duration needs operational/product approval before launch; it is not a guarantee of timely device delivery.

When a push delivery intent is inserted, a database trigger snapshots the policy version and computes its deadline from the earliest of the original outbox event time, notification creation, delivery creation and current database time. Delayed fanout cannot reset the clock; future-dated input cannot extend it. Callers cannot supply a deadline, and subsequent updates cannot change the saved deadline/version or turn that push binding into another channel. Migration backfill follows the same original-event rule with the initial policy.

Expiry affects the optional push channel. The inbox record, email intent and any already accepted provider observation remain intact. Replanning, backoff and worker restarts do not renew the deadline. Administrator delivery diagnostics use the existing Suppressed filter and show `PUSH_EXPIRED` for expiry suppression.

## Planning and send checks

`planPush` checks the saved deadline before creating device jobs. `planNextPush` selects one currently fresh unsupported intent, ordered by earliest expiry, using a partial expiry index and `FOR UPDATE SKIP LOCKED`. It bypasses expired backlog and avoids duplicate planning across concurrent workers. Its stable statement-time index range is followed by a current database-clock check after locking. `expireUnplannedPush` separately suppresses at most 100 expired unsupported intents per call and skips locked rows.

The dispatcher checks expiry before endpoint preparation and rechecks database time after provider preparation, account/session/device locks and current audience checks. Immediately before calling SNS, the adapter checks the absolute deadline again and derives a positive whole-second TTL, capped at 300 seconds. It rejects expired or sub-second remaining lifetimes without Publish. If the send boundary was already recorded, this definitive pre-Publish rejection records an immutable `expired` attempt and suppresses the job; it is distinct from ambiguous provider acceptance.

Android receives the remaining TTL in both FCM v1 payload and the SNS FCM TTL attribute. Production Apple and Apple sandbox use their respective `APNS.TTL` and `APNS_SANDBOX.TTL` attributes. This also fixes the previous sandbox attribute mismatch. The absolute deadline is internal transport metadata and is not added to the native notification payload; the existing recipient-bound UUID-only navigation contract remains unchanged.

These checks do not provide an exact device-delivery deadline. Clock synchronisation, SDK/network transit and provider behavior still require account-backed validation. Once Publish may have occurred, timeout/uncertainty stays held; expiry does not justify a resend or rewrite historical acceptance. SNS and FCM TTL are service delivery controls, not device-read receipts.

## Verification and activation limits

Tests cover original-event anchoring, delayed fanout, immutable policy snapshots, caller deadline rejection, policy access restrictions, preserved inbox/email state, expiry before preparation, expiry during preparation, retry expiry, definitive adapter expiry, bounded sweeps, locked rows and concurrent discovery. Real AWS SDK serialization is intercepted to verify Android, Apple sandbox and production Apple attributes, remaining TTL, invalid input and no Publish on expiry. The actual discovery SQL was checked for an eligible index range with sequential scans disabled; this is an index-capability check, not a production load benchmark.

See `output/implementation/push-freshness-verification.json` for current totals, restricted-runtime fixture and populated backup restore evidence. Local runtime still does not activate SNS. Continuous publisher/consumer composition, operator handling of planning failures, bulk activation load/backpressure, endpoint lifecycle recovery, live credentials/IAM and physical Android/iOS tests remain open. No real push notification or cloud deployment was performed.

AWS documents that [SNS TTL is relative to Publish and uses platform-specific attributes](https://docs.aws.amazon.com/sns/latest/dg/sns-ttl.html). Firebase documents [message lifespan and the default retention behavior](https://firebase.google.com/docs/cloud-messaging/customize-messages/setting-message-lifespan). The original-event deadline and immutable policy snapshot are application decisions layered on those provider contracts.
