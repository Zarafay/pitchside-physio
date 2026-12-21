# Reschedule proposals

Implemented locally for paid, confirmed bookings. Website and native app use the same API and proposal history. This is not a production release sign-off.

## Provisional response policy

`provisionalPolicy.rescheduleResponseHours` is 24 hours. A proposal expires at the earliest of that window, the original arrival, and the proposed arrival. The existing arrival lead time is retained. The business must approve this policy before launch.

The practitioner or original requester may propose. An organisation requester must still be an owner or manager. Only the other booking party may accept or decline; other managers, finance users, and administrators do not inherit that authority. An active linked replacement prevents rescheduling.

## State and concurrency

Migration 43 adds per-booking proposal ordinals, original schedule snapshots, proposed arrival, deadline, policy version and response/expiry receipts. Legacy closed decisions keep their unknown historical snapshot fields null. Only one pending proposal is permitted per booking.

Creation, response and expiry lock the booking before its proposals. Responses recheck database time after lock waits, including eligibility checks. Expiry is committed even when a response returns a conflict. Invalid schedule, party or requester membership also invalidates an open proposal. Expiry never updates the booking or job schedule; acceptance updates both and increments their versions atomically.

PostgreSQL timestamps retain microsecond precision when snapshotted and copied during acceptance. Converting those values through JavaScript Dates can falsely invalidate unchanged schedules and is deliberately avoided.

The scheduler selects invalid/due proposals before its bounded batch limit. Booking reads project an expired state immediately even before the scheduler persists the receipt. A new proposal can replace an inactive pending proposal in the same transaction.

## Inbox and email

Proposed, accepted, declined and expired events include the exact proposal ID, ordinal and booking schedule version. Fanout and SMTP preflight validate that generation, current state, current recipient access and the absence of a newer proposal. Pending notices also recheck the deadline. Stale queued notices are suppressed; already delivered inbox history remains historical and its booking link opens current arrangements.

Current booking parties and authorised club recipients receive relevant updates. Only the capable other party receives an invitation to respond. Local email contains fixture timing and an authenticated booking link, without private contact details. Real provider delivery remains disabled.

## Verification

`tests/reschedule-lifecycle.test.ts` covers deadline bounds, authority denials, expiry/accept races, booking-lock deadline waits, exact timestamps, scheduler batch progress, transactional rollback, stale fanout/SMTP suppression and local SMTP captures.

Chrome requester → Android practitioner QA verified: proposal and deadline, expiry preserving original booking, expired actions removed, a fresh proposal, Android acceptance, and the resulting schedule in both clients. Eight expected local email captures matched. Synthetic QA accounts and exact captures were removed afterward. Full-suite and restore results are recorded separately in `output/implementation/reschedule-lifecycle-verification.json`.

## Remaining release gates

The 24-hour policy is provisional. Provider-backed mail/push delivery, iOS native/device validation, signed releases and production operational/security checks remain separate gates. No public deployment was performed.
