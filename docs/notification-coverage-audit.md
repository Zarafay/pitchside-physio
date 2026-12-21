# Notification requirement coverage

The migration-199 source audit accounts for **227 planning definitions**: **223 have a located producer path**, **3 are Auth-provider flows**, and **1 has no distinct producer located**. There are zero unresolved source expressions and zero producers outside the catalog. These are source findings, not completed production-delivery acceptance. Reproducible results are in `output/implementation/notification-producer-audit.json`; remaining work is in `output/implementation/notification-remaining-work.json`.

The remaining source gap is `account.deletion_completed`. Existing account closure retains records and does not prove full erasure of database records, stored files or backups. The suspicious-session signal and operational security incident paths now have located producers; their scoped tests do not establish general fraud detection or live incident response.

This audit update traces the finite account suspension/restoration, five moderation notices, ten editorial lifecycle events, Auth/capacity incident observations and six staff invitation transitions. The staff expansion checks the current database action constraint and enabled history trigger. A quoted SQL prefix followed by concatenation is no longer mistaken for a complete event name. Required source markers fail closed when a manually reviewed expansion changes. No application behavior, runtime access rule or sending configuration is changed by this audit tool.

The following sections preserve historical audit findings and checkpoint counts; they do not supersede the current inventory above.

The audit examines TypeScript `emit` calls and forwarding helpers, manually traced finite dynamic expressions, and the current local database functions and installed triggers. It records source hashes and checks the current conversation-kind constraint before expanding message event names. All encountered expressions were resolved; no emitted names outside the catalog were found. Guards, templates and tests merely containing an event name do not count as producers.

This corrects seven false gaps in the older literal inventory: the four `message.*_released` names and three application-status names are emitted dynamically. The catalog's historical `specified_not_implemented` annotations are therefore not authoritative implementation status. The audit leaves them unchanged rather than automatically claiming runtime completion.

The structured coverage review (local artifact) originally grouped 34 unresolved definitions into the work items below. The email-identity follow-up now supplies one database producer and one verified provider-owned challenge flow, initially leaving 32 names without a located producer. Message reporting subsequently supplies one previously missing producer and three explicit review contracts, leaving 31 at that checkpoint. Required-evidence restriction/recovery now adds two producers, leaving 29. The email-identity row remains partially open:

| Area | Definitions | Remaining work |
| --- | ---: | --- |
| Email identity changes | 2, partially implemented | Verified change/profile sync and prior-session revocation now tested; former-address delivery and web/native settings now implemented; closure survival and admin purpose labels implemented; pending lifecycle, retention and device acceptance remain |
| Security incident detection | 2 | Meaningful signals and scoped, deduplicated incidents |
| Full erasure | 1 | Approved retention/storage/backup handling; closure is not full erasure |
| Eligibility transitions | 2 | Explicit restored/restricted semantics under a versioned eligibility policy |
| Job reopening | 1 | Publication/version and renewed matching behavior; reservation-expiry notification alone is insufficient |
| Message reporting | 4, implemented locally | Private intake/review and scoped notices tested; native/provider and policy acceptance remain |
| Conversation lifecycle | 2 | Defined close/access-change transitions and retained-read rules |
| Confirmed booking details | 1 | Allowed detail changes, authority/consent and notices |
| Case decision semantics | 2 | Reconcile proposed cancellation/support events with the existing `dispute.resolved` outcome |
| Case evidence | 3 | Private request/reply/deadline workflow; provider chargeback reminders are a different flow |
| Provider settlement | 7 | Account/transfer/payout state, failure/reversal and secure detail-change reconciliation |
| Advert provider payments | 2 | Provider-backed charge/refund handling under final commercial terms |
| Support assignment | 2 | Assignment/reassignment and response deadlines |
| Operational alerts | 6 | Persistent failure/lag/recovery evidence, thresholds and on-call routing |

Message reporting now has local intake/review evidence. Eligibility transitions are the next missing product workflow. Email identity remains a partially open security work item. The direct-Auth mismatch was reproduced and atomic synchronization/session revocation implemented in migrations 66/67, with soft-deletion tombstones excluded. See [email identity security](email-identity-security.md) for exact evidence and the remaining identity lifecycle acceptance, plus [former-address security notice](former-email-notice.md) for its scoped implementation and closure behavior. The ordinary destination and restricted-role follow-up is documented in [email send destination](email-send-destination.md); pending lifecycle, direct-Auth concurrency, retention and real-device/provider acceptance remain open.

The brief's notification requirements are on pages 28–29, with administrator requirements on pages 24–25. Its future-mobile-push wording is superseded by the user's explicit Android/iOS and push scope. Conversely, proposed event names and recipient-selector labels do not themselves authorize deployment or establish new product policies. Department-specific admin labels in the catalog do not prove separate staff permission roles; the current operational model uses `is_admin` plus live MFA.

For every located producer, final acceptance still needs recipient/authority checks, context/privacy assertions, deduplication, current-state/expiry behavior, correct web/native destinations, channel preference and provider-failure handling, plus real provider/device verification where applicable. Existing evidence must be assessed at that same scope. Source presence and a successful local email capture cannot establish all of those requirements.

Reproduce the inventories locally:

```sh
python3 planning/audit_notification_sources.py
PITCHSIDE_DB_CONTEXT=admin node --import tsx planning/audit_notification_producers.ts
```

The second command only reads the database and application source, then writes a local audit artifact. The reviewed work items are in `output/implementation/notification-coverage-review.json`; they require fresh semantic review when producers or requirements change. The original audit changed no application behavior. Its subsequent email-identity implementation is documented separately; no cloud resource or real provider delivery was changed. Release readiness remains false.

The message-report follow-up implements the previously missing intake producer and adds three explicit review/outcome contracts. Source inventory at the message-report checkpoint was **171 total / 137 located producers / 3 Auth-owned / 31 missing**, with zero unresolved expressions or outside-catalog producers. See [message reporting](message-reporting.md); this source count is not a production completion claim.


The current required-evidence checkpoint is **171 total / 139 located producers / 3 Auth-owned / 29 missing**. Restriction and restoration have 22 dedicated tests, browser-renderer journeys, exact local email capture and populated restore evidence within the **799/799 whole-suite pass**. Booking-specific risk recurrence/recovery and stale-delivery handling remain the next scoped work item. See `output/implementation/credential-eligibility-verification.json` and `output/implementation/booking-eligibility-risk-source-review.json`.


The booking-risk follow-up adds an explicit recovery contract and repairs recurrence/stale-delivery semantics: **172 definitions / 140 located producers / 3 Auth-owned / 29 missing**. The full local suite passed **825/825**; browser-renderer, exact local SMTP and restore evidence remain separately scoped. The next work item is private case/evidence request-response, including the existing case-description projection gap. See `output/implementation/booking-eligibility-verification.json` and `output/implementation/case-evidence-source-review.json`.


The private written case-evidence follow-up adds request, reply and reminder producers plus an explicit withdrawal contract: **173 definitions / 144 located producers / 3 Auth-owned / 26 missing**. Focused API, Chrome admin, Expo renderer, exact local email and populated restore evidence are in `output/implementation/case-evidence-verification.json`; the complete regression result is recorded there separately. Scanned case attachments, closure/retention acceptance, staff assignment and native/provider release acceptance remain open.
