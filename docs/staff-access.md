# Staff access — local implementation

This document records the delegated **support** increment. Independent verification access was subsequently added in migration 114; see [verification staff](verification-staff.md). Independent finance access was subsequently added in migration 115; see [finance staff](finance-staff.md). N49 remains incomplete: moderation, operations and the product-wide privileged-read audit still require implementation and acceptance.

## Authorization

`private.staff_access` stores versioned permissions without changing `public.profiles.is_admin`. Only a current, active, email-confirmed MFA administrator can change another active non-administrator's permission through `private.change_staff_access`. Self changes, unsupported permissions, stale revisions and unchanged submissions fail. The function locks the actor and target profiles and commits the permission, immutable change receipt, audit and outbox event together. The runtime can read these private tables but cannot update/delete them directly; browser roles have no table access.

Password-only staff sessions reach the MFA flow, but cannot use protected APIs. Migration 113 extends the existing direct Supabase Data API session boundary to delegated staff too. Both the signed token and current Auth session must have AAL2 and a verified factor; a previously issued AAL1 token does not inherit an upgraded session's access.

Support permissions cover support-case queues, ownership/status/history, assigned account conversations and verified guest replies. Full-admin financial, verification, recovery, operations and staff-assignment routes remain denied. Support delegation does not grant guest-email delivery recovery. Resource access and notification eligibility recheck current permissions after revocation, suspension or closure.

Existing account conversations require membership. A newly delegated staff member can review a case and assign it to themselves to join its conversation. The API supplies `can_open_conversation`, and web/mobile show an assignment explanation until that permission is present. An inaccessible conversation is not offered as a working navigation target.

## Receipts and notifications

`staff.access_changed` produces generic in-app/email notices for the subject and current full administrators. The subject is “Staff workspace access changed,” since the administrator recipient may be reviewing another account. The exact event, immutable change receipt, original audience, active account and latest permission revision are checked before delivery/display. No raw case content, MFA secrets or other account identifiers appear in the notice. Email remains local Mailpit capture.

Staff-access records/history, support-case detail/history/queue, assignee search and guest-message history reads emit `staff.protected_read` receipts before returning protected results. These record the actor, resource, fixed scope and permission, not search terms or conversation content. The final read boundary rechecks current permission and live MFA while holding the same profile lock used by permission changes. This is not a claim that every privileged route in the entire product has completed N49 auditing.

Own exports include current permission and own subject/operator change receipts through explicit projections. They omit the other subject/operator account IDs and email addresses. Full account closure and configured long-term staff-history retention still need dedicated acceptance for this new record family.

## Interfaces and acceptance

The web account directory now provides independent support and verification grant/removal controls. The app has a full-admin staff-access screen and reuses the same mutation hook/API. Support management controls use the effective delegated permission. MFA and support labels refer to staff rather than implying full administrator authority.

Actual local Chrome/Expo-web acceptance exercised administrator MFA, directory search, grant, support MFA, case assignment, a synthetic account-conversation reply and cross-client revocation. Revocation removed the displayed mobile messages/reply composer on refresh. Both synthetic sessions were signed out and fixtures removed. The dedicated mobile administrator grant-management screen still needs its own UI acceptance; native device execution remains separate.

Tests include the previously failing AAL1 direct-REST case, current-session downgrade/suspension, concurrent revision conflicts, notification rollback, safe exports, guest replies and revocation, and actual denied full-admin requests. The exact current results and limitations are recorded in `output/implementation/staff-access-verification.json` once final checks finish. The earlier 1,274-test full-suite checkpoint predates these changes.

A populated isolated PostgreSQL restore preserved one current staff grant and three immutable changes, with matching row/constraint/access and relevant function digests. This is local recovery evidence, not production disaster-recovery certification. No public deployment or external email/payment action occurred.

## Post-migration-145 read boundaries and mobile workspace

The administrative summary, directory, account history, overview, jobs, non-financial queues, privacy-request queue and message-report list/detail now call the shared protected-read boundary before returning their results. Receipts contain fixed scope, permission and `outcome: allowed` together with actor/resource identifiers. Search text and message evidence are excluded. Receipt failure prevents the protected response. Message evidence retains its existing `message.report_evidence_viewed` receipt in the same freshly authorized transaction. This does not yet prove complete product-wide denial/write/resend audit coverage.

Account and Inbox now lead to a grouped mobile staff workspace, instead of eleven administrative buttons preceding conversations. Only destinations allowed by the effective role appear; password-only staff first complete MFA. Direct incident and message-report routes also use the MFA gate. Integrated Back falls back to the workspace from administrative destinations and to Account from the workspace. API authorization remains authoritative. The maintained 166-check increment passed, including five mounted HTTP audit tests covering all nine reads, denied roles/MFA, failed audit writes, concurrent demotion and Auth-session revocation. Expo-web UI acceptance verified all eleven admin destinations and Back, password-only direct-route MFA, finance-only/combined roles, revoked access and ordinary-account denial at 390/320 widths. The staff-access empty-selection text warning was fixed. Synthetic sessions were signed out and fixtures removed. These are browser-renderer checks, not physical-native acceptance; see `output/implementation/post-m145-staff-read-workspace.json`.
