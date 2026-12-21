# Private message reports and review

A conversation participant can report another person's released message from the web or mobile conversation. The private receipt stays accessible after thread access is lost, without exposing the original message, author identity or review notes. An administrator can open private evidence, start review, complete without removal, or remove the message. Administrators cannot review their own reports or reports concerning their own messages.

This is separate from the existing pre-delivery moderation of fixture free text. The operational staff model remains administrator plus live MFA, not departmental staff roles.

## Authority and persistence

Migration 71 adds `private.message_reports` and `private.message_report_reviews`. Browser Data API roles have no table privileges. Runtime can insert/read reports and change only their review status/revision/reviewer/time; it cannot rewrite report ownership or the submitted description. Review reasons remain private. Evidence reads write a metadata-only audit.

Intake checks the active account, released message, different author and current conversation authority. It locks mutable membership/job authority while checking access. The conversation association itself is read-only for runtime. A reporter/message uniqueness key makes identical retries return the same receipt; conflicting retries receive 409. A per-account transaction lock serializes intake and enforces the provisional 20 reports per rolling 24 hours policy in `packages/contracts/src/policies.ts`.

Review checks current active administrator authority in addition to the route's live MFA/session check. Report/message row locks and the expected revision serialize competing decisions. A removal changes the message to rejected in the same transaction as the report decision, audit and outbox events. The old initial-moderation endpoint only approves pending messages, so it cannot release a removed message. Delayed message notifications now recheck that their referenced message is still released before fanout and email/push dispatch. This does not recall an already-started provider delivery.

Account closure clears report descriptions and internal review notes associated with the closing reporter or message author; notes authored by a closing reviewer are also cleared. Original message evidence is referenced rather than copied, so the existing closure scrub is respected. Generic decision history remains. Self-service exports include only the reporter's report details, not another person's message or internal notes. The new test verifies the closure-state trigger; it is not a fresh complete external Auth/storage account-closure exercise.

## Notifications and routes

The existing `message.reported` contract now has a producer. Three explicit lifecycle contracts were added: `message.report_reviewing`, `message.report_resolved` and `message.report_removed`. Reporter and independent staff receive scoped generic status notices; the message author receives only the applicable removal outcome. The author never receives the report description, category or reporter identity. A stale report revision, demoted/suspended/closed recipient or conflicted administrator is rejected by the shared notification guard.

In-app and local email use the same committed events. Push uses the existing delivery infrastructure and generic payloads; real provider/device acceptance remains separate. Notices link to `/message-reports?id=…` for personal receipts and `/admin?tab=message_reports&report=…` for web review. The mobile allowlist maps the latter to `/admin/message-reports?report=…`. Both clients update the URL when a report is selected or closed.

The self and admin lists return at most 25 reports with opaque UUID cursor boundaries. They are ordered by the report UUID, not advertised as chronological. The independent admin list does not show raw evidence or reporter identifiers; its detail route logs evidence access. Reporter receipts may show their own submitted description, while author-only removal receipts stay generic.

## Verification

The first focused run exposed an unnecessary `FOR SHARE` on the read/create-only conversation table: actual API intake returned 500. A restricted-runtime reproduction showed PostgreSQL error 42501. The redundant lock was removed without broadening table grants. The next run passed 50/50 across message reports, message history and the notification runtime, including 20 new reporting scenarios.

Browser testing used three synthetic sessions. Web intake and its receipt passed; administrator password plus TOTP opened the notification-linked evidence; review then removal hid the message from the recipient's mobile conversation. The Expo web renderer submitted a second report and an MFA administrator completed it without removal. The reporter saw only the generic outcome, with no internal note. The initial mobile admin link incorrectly reached the profile branch; route precedence was corrected and the successful review observed. Report selection was also corrected to update the URL. A 390×844 administrator review layout was visually inspected. All sessions were signed out and the viewport override reset.

`output/implementation/message-report-browser-verification.json` records the observed journeys and 16 exact local email captures across report/review/outcome phases. A populated migration-71 backup/restore matched two reports, three reviews and the closure-purge function digest; see `message-report-restore.json`. Synthetic fixture accounts and captures were removed afterward.

Full local regression passed **777/777 across 60 files**. Final build/typecheck/lint and clean-state evidence are recorded in `output/implementation/message-report-verification.json`. The earlier 757-test email checkpoint does not by itself establish this implementation.

## Remaining acceptance

Physical Android/iOS report journeys, cold-start notification entry, real email/push delivery, final moderation/retention policy and broader independent security/load review remain release work. The per-day intake limit is provisional. The author's own conversation history now explicitly labels removal after review, while pending or initially rejected messages keep their original labels. No hosted service, public deployment or real provider delivery was changed.

The first whole-suite run passed 776 and failed one export-section-count assertion (27 expected, 28 after adding the explicit own-report section). Its privacy assertions passed. The contract now expects the additional section explicitly. Mobile lint also identified synchronous effect resets; list/detail/error/draft views now derive from route/request keys and asynchronous responses without suppressing the lint rule. Final follow-up evidence is recorded separately.

A subsequent full run retained 776 passing assertions but exposed one export test race plus an email-destination teardown deadlock. The export fixture had rewritten completed SMTP evidence into a pre-send claim; it now stages a separate claimed attempt atomically. Teardown now locks profiles before deliveries using NO KEY UPDATE, matching the sender boundary without blocking fanout foreign-key checks. The isolated 16-test regression and types passed before the final full rerun. Both failed reports are retained in the verification artifact.
