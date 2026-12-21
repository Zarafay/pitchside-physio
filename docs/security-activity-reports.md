# Account activity reporting and administrator review

Local implementation at migrations 143–144. An owner can recognise or report an actual Auth password-risk alert from account settings on web and mobile. Recognition can later be escalated. An alert is evidence of repeated unsuccessful password checks followed by a valid password check, not proof of a completed sign-in or account compromise. See [password-risk scope](password-risk-alerts.md).

Each response binds the authenticated owner to the exact stored alert. The source must have the expected Auth-owned reason, profile resource, null actor and owner-only audience. A versioned report and immutable transition receipt make concurrent or repeated responses idempotent. Conflicting responses return a refresh-required conflict. A persistent five-per-minute owner budget also covers differently cased route variants.

A report atomically opens an operational security incident. Only a current full administrator with a current verified MFA session can review it. Existing incident acknowledgement starts the owner-visible review; explicit resolution requires a bounded owner-visible response. Private acknowledgement notes remain private. Report locks precede incident locks. Review completion closes the review condition; it does not certify account security, revoke sessions, reset a password, suspend an account or perform recovery on the owner’s behalf.

Four essential owner events cover recognition, reporting, review start and completion. They use the shared outbox, inbox, email and push-delivery infrastructure. Exact transition/envelope binding and current active-owner checks apply at fanout, dispatch, API inbox reads and direct Supabase notification reads. Admin operational notices retain current-admin checks. Owner email and push contain generic context and a settings link; the administrator’s response is read inside the authenticated workspace. Historical owner transition receipts remain meaningful after later transitions.

Private report tables are unavailable to browser roles. Runtime can insert receipts but cannot update/delete them. Account exports include owner report history and public responses, excluding administrator identity and private notes. Closure reports count retained security reports and current-owner reads/delivery are denied after closure. Full retained-record erasure is still a separate open production requirement; these records are not silently erased by closure.

Verification:

- 51 selected tests across security activity (14), operational incidents (11), account sessions (13) and password-risk detection (13). Covers the real Auth signal, restricted API, duplicate/concurrent commands, rollback at intake/resolution, role/MFA/state changes, foreign/forged receipts, Data API isolation, pagination, rate limits and exact local email capture.
- Mobile-owner to web-admin and web-owner to mobile-admin journeys verified through the UI, with both admin MFA gates. Two reports completed; all seven owner transition emails matched their exact local captures. Test sessions signed out and synthetic data removed.
- Workspace typechecks, mobile lint, web build and Android/iOS/web JavaScript export passed. Expo web was used for visual checks; no physical-device delivery acceptance is claimed.
- Populated isolated restore at migration 144 matched two reports, seven transitions, data/schema/access digests and security notice/closure guards. Evidence: `output/implementation/security-activity-restore.json`.

This is a scoped local workflow, not certification of all account-abuse detection, hosted Auth hook availability, external email/push delivery or production readiness. No public deployment, real payment or internet email occurred.
