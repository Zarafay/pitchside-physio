# Former-address email-change security notice

Migration 68 extends the committed verified-identity transaction. In addition to profile synchronization, session revocation and the self-only outbox/audit entry, it captures the former verified mailbox in `private.email_change_notices`. No address is stored in notification metadata or audit detail. If the receipt cannot be inserted, the identity transaction rolls back. Unverified old addresses and Auth soft-deletion tombstones do not produce this receipt. Historical events without a trusted receipt are not backfilled from current profile data.

## Delivery and privacy

The existing single inbox notification has two distinct email delivery purposes: `primary` uses the current profile destination; `former_email` uses the private receipt. The uniqueness constraint is now `(notification_id, channel, delivery_role)`. A database guard prevents purpose changes and requires a matching identity event, recipient and receipt for a former-address delivery. Runtime can read receipts and invoke bounded expiry cleanup; it cannot insert or edit destinations. Browser roles have no receipt-table access.

Both deliveries use the existing claim/lease, retries, local Mailpit transport and optional SES/SQS adapter pipeline. Fanout binds both purposes in the same transaction; replay does not create a second inbox entry or duplicate delivery. The former-address notice is generic, contains no new address, booking detail, sign-in token or verification code, and links to the public support route. Its destination is not rewritten by a later profile change. Essential security mail ignores optional message/discovery preferences; email suppression is checked against the actual former mailbox. Migration 69 prevents account closure from silencing an unexpired former-address notice. Only that generic, verified-destination security delivery and its parent notification survive; ordinary current-address and push deliveries are removed as before. A delayed fanout after closure creates only the former-address delivery. Expired receipts do not qualify, and closure's retention report records the number of unexpired security notices. Administrator delivery results explicitly label the former-address purpose without exposing its mailbox.

## Expiry and evidence retention

A **provisional seven-day** receipt lifetime is encoded in the database default, consistent with the existing local closure-receipt window. It is an implementation policy requiring production retention review, not an approved legal retention schedule. The local supervised worker runs expiry cleanup every 2.5 seconds; a hosted worker must explicitly include equivalent maintenance before release.

Preparation and the send boundary recheck the receipt against database time. At the send boundary the receipt is locked before the delivery; expiry cleanup uses the same order. A second time check after acquiring a potentially delayed row lock prevents a wait from carrying an expired notice across the start boundary. Expired or purged notices are suppressed. A provider send already started cannot be recalled by this cleanup.

Bounded cleanup removes the former address, its delivery SMTP recipient/message/content snapshots and local reconciliation identifiers, and its correlated SES attempt/receipt evidence. Generic delivery status and provider identifier remain for operational history. It does not reset ambiguous/accepted work for automatic resend, remove the ordinary current-address delivery, or recreate a purged destination on event replay. Local captured mailbox content and provider-held data/backups have separate retention; this implementation is not complete erasure of those systems.

## Validation

Tests in `tests/email-change-notice.test.ts` exercise actual Auth changes and two exact Mailpit captures, single-inbox fanout and purpose deduplication, two-purpose queue binding, historical events without receipts, later profile changes, essential preferences, destination-specific suppression, preflight failure/retry, expiry during preparation and after a database-lock wait, private-evidence cleanup, browser/runtime grants, receipt-write rollback and exclusion of previously unverified addresses. Existing email identity, worker lifecycle, notification runtime and SES feedback suites run alongside them.

Final **750/750 across 58 files**, **83/83 final affected-workflow checks**, the earlier **106/106 pipeline checks**, TypeScript, and populated 69-migration restore passed. Exact evidence is recorded in `output/implementation/former-email-verification.json`. This work changes local code and schema only. No hosted Auth setting, cloud resource, real outbound email or public deployment is involved.

Remaining identity lifecycle acceptance includes explicit cancellation, concurrent request-versus-confirm and direct-provider concurrency outside the application lock, completed native-device/live-provider validation. The overall platform still has other catalog gaps documented in [notification coverage](notification-coverage-audit.md).

## Regression finding

The broader run exposed an existing Mailpit worker recovering expired SES queue claims. An explicit `runWorker()` reproduction made this deterministic. Local maintenance now filters to unqueued Mailpit/unbound claims; the SES runtime retains its queue-specific recovery scope. The initial failing reports are preserved; the corrected seven-file focused run passed **106/106**.

The first full regression exposed three older test upserts naming the removed two-column delivery uniqueness key. Their conflict targets now include `delivery_role`; their behavioral assertions are unchanged. The initial **743 passed / 3 failed** report remains at `.local/former-email-full.json`. Closure-specific tests and the final affected-workflow run verify notice survival before/after fanout, expired-notice exclusion and private administrator labels.

Migration 70 follow-up: actual restricted-role testing found that direct receipt `FOR SHARE` required a write privilege the runtime intentionally lacks. The narrow receipt-lock function fixes that path; the running API worker now supplies exact local-capture acceptance. Earlier admin-driven capture tests did not establish it. See [send destination and runtime verification](email-send-destination.md).
