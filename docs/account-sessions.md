# Account sign-in controls — local checkpoint, 8 December 2026

Account settings on the website and mobile app now show the owner's active Auth sign-ins and allow ending one other sign-in after password confirmation. The current sign-in stays active. The list deliberately shows sign-in and token-refresh times, not invented device names, locations or last-action timestamps. It returns at most 100 entries and indicates when older entries remain.

GET `/api/v1/me/sessions` returns only session UUID, start time, last refresh time and the current-session flag. POST `/api/v1/me/sessions/:id/revoke` accepts only a password; the actor and current session come from validated Auth claims. It requires an active, unsuspended account, and verified MFA for administrator/department staff access. Confirmation attempts have a persistent per-account budget. Ordinary browser roles cannot call the private SQL helpers or read Auth tables; the runtime has only narrow helper execution.

Migrations 138–139 implement a serialized owner operation with a fresh profile/session/assurance check after locking. Deleting the selected Auth session, its cascade-dependent access records, an audit receipt and `auth.session_revoked` outbox intent are one transaction. A missing/foreign/already-ended target returns the same non-success result without another receipt. The current session cannot be targeted. If the receipt cannot be recorded, revocation rolls back. A retry can only address the same explicit UUID; there is no broad “delete whatever sessions now exist” command.

The security receipt is owner-only, has no target UUID, password, IP or device details in its payload, and is not disabled by optional-message/discovery preferences. Its authenticated link opens web settings or mobile profile settings. Both clients clear the password after an attempt, prevent duplicate submissions, allow cancelling the confirmation, and offer list refresh after an uncertain response. Ending an existing sign-in does not prevent somebody with valid credentials from signing in again; the UI directs unrecognised activity to password reset and support.

Verification:

- 13 session-control tests, including exact owner projection, wrong password/current/foreign target denial, actual live-API and direct Supabase stale-token denial, rejected refresh, exact local email capture, concurrent duplicate commands, database-clock expiry after locking, rollback on failed receipt, bounded lists, restricted grants, persistent attempt limits and fresh MFA-token assurance.
- 11 retained passing checks from the same-increment native session/API and atomic password-security regression. The earlier 12 session tests are superseded by the final 13; total selected evidence is 24 tests across three files, not 36.
- Browser acceptance with one synthetic account: web revoked the mobile sign-in; mobile asked to sign in again. After sign-in, mobile revoked web; web returned the sign-in gate. Both notices opened the settings destination. Cancel, integrated Back and Home worked. Two local email receipts were accepted; sessions were signed out and the synthetic account/exact captures removed.
- Workspace TypeScript, mobile lint, Next production build and Android/iOS/web JavaScript export passed. No physical-device or release-build acceptance is implied.
- Populated local dump/restore at migration 139 passed, including both new function definitions and browser/runtime execution grants. The synthetic two-notice account was present in that snapshot. Cleanup returned five accounts, six jobs, one booking, 26 completed backup receipts and 17 healthy workers; no running backup, fault constraints or open incident remained.

Evidence: `output/implementation/account-sessions-verification.json`, `account-sessions-ui-evidence.json`, `account-sessions-restore.json` and `account-sessions-baseline.json`.

This increment supplies the owner response control for future suspicious-session detection. It does **not** implement that detector, automated security-incident escalation, production retention/erasure or actual provider/native release acceptance. The full goal remains active. All work stayed local.

Provider behavior references: [Auth session identifiers](https://supabase.com/docs/guides/auth/sessions) and [sign-out semantics](https://supabase.com/docs/guides/auth/signout). Existing API/RLS live-session checks provide the immediate application-access denial tested here; JWT expiry alone would not establish that result.
