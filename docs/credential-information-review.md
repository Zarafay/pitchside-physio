# Credential information review

Local implementation of brief page 24's separate **approve / reject / request additional information** actions. This is not professional accreditation, a provider-delivery guarantee, or production sign-off.

## Review lifecycle

An administrator with a currently verified MFA session can request information on pending or rejected evidence. The question is 10–2,000 characters and the current credential review version is required. Approved evidence must be explicitly rejected before requesting information; an information request cannot silently revoke approval. Expired evidence requires replacement.

Requesting information moves the credential to `needs_information` and creates a private exchange. The practitioner sees the request in Profile & credentials on web and mobile. A 10–4,000-character response moves the original evidence back to pending review. It never approves the evidence or restores eligibility. Duplicate identical responses return the original success without another event; a changed response or superseded request conflicts.

The practitioner may link an existing replacement uploaded through the ordinary private document pipeline. It must belong to that practitioner, be a different document and have the same credential kind. Linking does not copy or approve the replacement. Administrators review each document independently; malware quarantine and expiry gates still apply.

The administrator can reject an outstanding request with a reason, approve after receiving the response, or ask a follow-up. Follow-ups retain earlier exchanges. Final decision notes are stored with the exchange. History is private to the credential owner and an MFA administrator, with 25 records per page and a one-record lookahead. The live review queue has a separate “Awaiting information” filter; rejection is now labelled “Reject document”.

## Consistency and privacy

- Credential-row locks serialize requests, replies and decisions. Review versions advance on state, note, review timestamp, storage path or expiry changes. Every decision on a credential with information history requires the current version, including after an exchange closes.
- One open exchange per credential is enforced by a database unique index. State, history, audit and outbox writes share the transaction.
- `verification.more_information` notifies the practitioner. `verification.resubmitted` notifies the practitioner and active administrators. Both use inbox and email; native provider push remains unconfigured.
- Event metadata and email bodies exclude the question and response. Notifications lead to the authenticated profile or admin review queue. Exact exchange/version, active account, current audience and unresolved phase are checked at fanout and again immediately before SMTP.
- Club owner, manager and finance membership never grants access to practitioner review correspondence. Anonymous and direct authenticated database clients cannot read the private table.
- Personal account exports include only that owner's correspondence and final review explanations; internal administrator identities are excluded. Credential deletion cascades to the exchange history. Closing-account writes are blocked at the restricted database connection.
- Android history opening refreshes the credential summary as well as the correspondence, so an already-issued decision replaces the previously loaded pending state.

## Evidence and boundaries

Dedicated lifecycle tests cover MFA/role boundaries, request/reply/follow-up/final decision, concurrency, duplicate requests and replies, stale review versions, ownership/type constraints on replacement links, safety/expiry gates, transactional rollback, direct database privacy, closing-account guards, own-data exports, history pagination, stale claimed-email suppression and real local SMTP capture matching.

Chrome QA used a synthetic MFA administrator and practitioner to send and answer a request. Android API 36 emulator opened a follow-up notification, submitted a response, and displayed both exchanges and the final decision. The administrator reviewed the Android response and approved the synthetic credential through Chrome. The latest Android history controls and summary refresh were visually checked; both sessions were signed out and fixtures/captures removed.

See `output/implementation/credential-information-verification.json` for the exact automated run result. Android uses the existing locally built debug client with current Metro JavaScript. iOS JavaScript export/type checking is not a native iOS or physical-device verification. Real email provider delivery, push credentials, legal eligibility rules and release operations remain separate gates.


## Credential restriction and recovery

Migration 72 records private, versioned required-evidence state for each active practitioner. The provisional policy remains qualification plus insurance; this change does not approve new professional or student eligibility rules. An initial approval establishes evidence history silently. Loss of current, approved, scan-cleared required evidence emits `eligibility.restricted`; recovery of a previously approved required kind emits `credential.restored`. An approved replacement prevents an old document's expiry from restricting the same kind. Duplicate evaluations emit neither transition. Policy-version changes silently establish a new baseline.

Transitions, state and audit commit together under the practitioner profile lock. Delayed inbox/email/push planning checks the original owner, active account, current policy/revision and fresh evidence. A later change, suspension, closure or unscheduled date expiry invalidates the old notice. These notices exclude private document titles and point to the owner's Profile screen. Existing credential approval notices remain separate decisions; restoration describes the required-evidence change. Closing an account removes transition memory, and personal exports include only the owner's state.

Web and mobile profiles show each current required check. Current-day evidence does not imply eligibility through a future booking's end date, matching profession or availability; students remain excluded from independent bookings. Restoring a suspended account retains pending professional verification. A clean safety recheck of already approved evidence can recover current status; a clean newly uploaded document still requires approval.

The synthetic Chrome journey verified restricted status on web and the Expo web renderer, administrator MFA and approval, the restoration inbox link and refreshed current-evidence status. The mobile renderer was visually checked at 390×844 and both sessions were signed out. Exact local SMTP capture was checked for both transitions. This is not native device or live email/push provider acceptance. See `output/implementation/credential-eligibility-browser-verification.json` and the populated restore report. Booking-risk reminder/recovery semantics, final eligibility policy and release validation remain open.


## Booking-specific eligibility risk

Migration 73 provisions a private state row with each booking. Current required evidence and booking-end eligibility remain separate. Repeated identical risk checks produce one warning; a later recovery produces `booking.eligibility_recovered`, and a subsequent loss starts a new warning. A changed practitioner or schedule invalidates the older context. Historical unversioned risk events are suppressed at planning/dispatch, rather than being treated as a current warning.

The evaluator locks the practitioner then the already-provisioned state. It does not lock the booking or job from that path, avoiding reversal of the existing payment/reschedule lock order. Periodic maintenance checks at most 100 oldest checked bookings per cycle and skips busy profiles. Credential decisions/scans, approved reschedules and removal of an availability block also reevaluate affected bookings. Concurrent schedule changes can make an observed event obsolete; delivery recomputes the context and live eligibility before allowing it. Delayed catch-up does not claim every transient state was observed.

Notices require the original recipient and current booking-party or administrator access. Inactive/suspended recipients are denied. Expired reservations, ended cover and cancelled bookings receive no upcoming-cover warning or recovery. Student/profession, active account, verification, document validity through booking end and availability gates remain in place. Recovery does not change booking/payment/case/payout status. The private state retains no document labels or evidence body and follows the retained booking lifecycle; deleting a booking cascades its state.

The booking detail API and both clients show generic live checks after ordinary booking authorization. Synthetic Chrome requester risk navigation, MFA-admin approval, admin recovery navigation and mobile-renderer risk/recovery links were checked, including a 390×844 layout. Six exact local SMTP captures cover both transitions to requester, practitioner and admin. The populated migration-73 restore includes state/event/initializer digests. Native-device/provider delivery, final business policy and production scale acceptance remain separate gates.
