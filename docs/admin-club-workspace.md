# Administrator club workspace

Implemented locally on 8 December 2026. Clubs & teams directory rows and the clubs listed in an account overview now open a dedicated club workspace. It uses the existing administration sidebar, with a compact club heading, real activity counts and separate Members, Requests, Bookings and Invitations sections.

## Access and projections

`GET /api/v1/admin/clubs/:id` requires current active, unsuspended administrator access and current authenticator verification inside the read transaction. Ordinary members, club owners/managers, password-only staff and demoted administrators are denied. Reads create metadata-only `admin.club_viewed` audits; names, emails and search terms are not copied into the audit. Responses inherit `Cache-Control: no-store`.

Every list is scoped by organisation ID. Members show current account identity, club role and account availability. Requests show fixture/ongoing role status, dates, quote/applicant counts and owner/payer account links. Bookings show fee currency, stored payment/payout states, payer links and open case counts. Unrevealed bookings omit the practitioner's identity; private case text, provider identifiers and venue contacts are not part of this overview. Invitation rows contain recipient email, role, current/expired status, expiry/response dates and inviter name without capabilities or secrets.

The summary reports current members, available owners, live requests, future confirmed bookings, open booking cases and non-expired pending invitations. “Live requests” excludes removed or past-deadline requests. A club with no active, unsuspended owner gets a review notice. These counts do not infer revenue or settlement completion.

## Navigation and operation

Each section has its own 25-record pagination. Status and member-role filters are validated against the selected section; literal text search cannot expand into SQL wildcards. Count and page rows come from one SQL snapshot. Page, section and filters live in the URL and survive reload/back. Clear filters, retry, refresh and All clubs & teams controls provide recovery paths. Account, request and booking links open their existing protected review screens.

This workspace provides administrative oversight. Invitation acceptance, membership changes and ownership consent continue through their existing authorised workflows. No new unilateral club-access mutation, automatic suspension or financial action was added. Native user club management remains separate from this responsive administrator website.

Migration `202612080198_admin_club_indexes.sql` indexes club requests, associated booking lookup and invitation history. Each read transaction has a 10-second statement timeout.

## Verification

The maintained club suite covers current MFA/admin authority, club isolation, member roles and availability, private/unpaid projections, invitation status, malformed/wrong-section filters, time-sensitive counts, audits and independent pagination beyond 25 records in all four sections. Existing directory tests run alongside it. Final results are recorded in `output/implementation/admin-club-workspace-verification.json`.

Chrome checked a retained synthetic club end to end: directory → workspace → member account → club, request/booking records, filtered booking → details → Back, reload persistence, clear filters, invitation empty state and 390/320px widths without horizontal overflow. Duplicate generic headings were removed from the detail view. Browser console errors were absent in the final check. Native-device acceptance and whole-product regression remain separate release gates.
