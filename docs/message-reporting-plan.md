# Message reporting implementation contract

Status: implementation and focused/browser verification now exist; see [message reporting](message-reporting.md) for scoped evidence and remaining acceptance. This contract remains the requirement reference, not proof of release readiness. This closes the missing user-report workflow identified by `notification-coverage-review.json`; existing pre-delivery message moderation remains a separate workflow. The operational staff model is the existing administrator permission plus live MFA. No department-specific staff role is implied.

## Intake and private ownership

A signed-in, active conversation participant may report another author's released message that they can currently read. A message UUID or notification link is not an access grant. Reject own messages, pending/rejected messages, unrelated threads, removed organisation membership, suspended accounts and stale sessions. Recheck current conversation access within the write transaction.

Store reports in the private schema. Record reporter, message/conversation references, category, a bounded description, timestamps, revision and review outcome. Never put the description, original message body, reporter identity or internal review notes in public event metadata, inbox/email/push content, queue search previews or the accused person's projection. Browser database roles get no table privileges. Runtime gets only the privileges needed by the API.

Use one report per reporter/message. Identical retries return the existing receipt without generating another event; conflicting retries return a conflict. Enforce the per-account intake limit atomically, under a documented provisional policy. A failed transaction produces no report, notification or audit fragment.

Prefer referencing the retained message over creating an additional unbounded copy of message content. Account closure already replaces authored message bodies; report detail must clearly indicate unavailable evidence rather than restoring that body from a snapshot. Closure handling for reporter descriptions/internal review notes must be implemented and tested explicitly before this workflow is accepted. Retention policy remains a release gate.

## Review and outcomes

The administrator queue shows bounded, paginated report metadata and actionable state. Opening private evidence requires current administrator authority/MFA and writes a metadata-only access audit. Administrators who authored the reported message must not obtain reporter identity or private evidence through this workflow; reporters retain only their own receipt projection. Prevent a staff member from adjudicating their own report or a message they authored.

Support a revision-checked transition into review and explicit terminal outcomes such as no action and message removed. Require a bounded decision reason; keep internal notes separate from participant-facing outcome text. A removal must atomically change message visibility and record the decision. Existing initial-moderation actions must not accidentally release a message removed after a report. Repeated or stale review submissions must not duplicate decisions or notices.

Current reporter history may remain accessible as a self-owned receipt after conversation access is revoked, but it must not include another person's message, identity or conversation content. The reported author receives only an applicable generic outcome for their own message; they never receive the report or reporter details. Suspended/closed recipients and demoted staff must be rechecked by fanout and delivery.

## Notifications and clients

Implement the catalog's `message.reported` producer with separate reporter/admin projections and authenticated destinations. Define explicit reviewed/outcome event contracts rather than reusing unrelated booking-dispute events. Every committed report/review/outcome must have scoped in-app and email delivery; push uses the same recipient guard and existing local/provider constraints. Test stale revisions, duplicate fanout, suppression, generic payloads, current authority and destinations.

Web and mobile conversation bubbles need a report action with category, bounded description, retry-safe submission and a clear receipt. Include a self-owned report-history/detail view so an outcome notification opens useful information even if the original conversation is no longer accessible. Admin review belongs in the existing console with evidence access, decisions and revision conflict feedback. Add explicitly allowlisted mobile notification routes; do not silently route report links to an unrelated profile screen.

## Required evidence

- API matrix: anonymous, reporter, author, unrelated participant, current and removed organisation staff, suspended/closed account, MFA administrator, password-only administrator, demoted administrator and conflicted administrator.
- Concurrent identical/conflicting intake; atomic anti-abuse limit; concurrent/stale decisions; transactional rollback; removed-message visibility; no resurrection through initial moderation.
- Reporter/admin/author field projections; direct Data API denial; restricted-runtime privileges; metadata-only evidence audit; closure cleanup and self-service export projection.
- Exact local email captures for reporter acknowledgement, staff intake and scoped outcomes. Current-state guards for delayed fanout, email and push; no report/message content in generic notices.
- Web and Expo-renderer report/review journeys and links, including errors/retries. Clearly distinguish those from physical/signed Android/iOS acceptance.
- Migration and populated backup/restore; focused tests, appropriate client builds/typechecks, then full regression and synthetic-data/capture cleanup.

No test or UI acceptance is claimed by this plan. Implement this workflow next while retaining the pending email identity lifecycle, direct-provider concurrency, real-device/provider and retention gates.
