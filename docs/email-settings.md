# Email address settings

The website Preferences screen and shared Android/iOS Account settings screen now use the same authenticated API to request and confirm an email change. The existing verified-identity database trigger remains the authority for profile synchronization, old-session revocation, and the committed security event/audit.

## User flow

1. Sign in and open account settings. The server shows only this account's current and pending addresses.
2. Enter a new address and current password. Administrators must also have completed live MFA. Password checking creates and immediately revokes an isolated verification session; the original caller's token initiates the Auth update, so an administrator's MFA is not replaced with a password-only session.
3. Auth sends a different six-digit code to the current and proposed address. Enter each in its matching field, in either order. Confirming one leaves the current identity active; both are required.
4. The final confirmation commits the verified change and revokes existing sessions. The API also revokes the fresh confirmation session returned by Auth, returns no access/refresh token, and clears browser cookies. The mobile client clears its stored session and returns to its profile sign-in screen. Sign in with the new address; administrator MFA factors remain in place.

Codes expire after 30 minutes. Resending requires the password again. The UI preserves the other code field when one is submitted, clears password values after requests, shows invalid/expired-code errors, and disables submissions while busy. The local template contains codes and an ordinary settings link, without Auth verification URLs or session-bearing redirects.

## API and security boundaries

- `GET /api/v1/me/email`: own current/pending identity, requiring an active signed-in account and administrator MFA where applicable.
- `POST /api/v1/me/email/request`: strict `{email,password}` body; verified current identity, different proposed address and password confirmation required. The Auth request uses the validated caller's token, fixed configured local endpoint and a bounded timeout. Provider error content is not returned.
- `POST /api/v1/me/email/verify`: strict `{mailbox:"current"|"new",code}` body. The server selects the actual address from Auth's current account state; the client cannot submit a different account ID or arbitrary destination. The Auth verification purpose is always `email_change`.
- Request/resend and verification share an account-scoped database try-lock. An overlapping application operation gets HTTP 409 and a retry instruction; unrelated accounts continue. See [concurrency verification](email-change-concurrency.md).
- Persistent per-account budgets allow five request attempts and ten verification attempts per minute, shared across route casing/trailing-slash variants. Existing IP protection and origin/session checks also apply.

OTP hashes are bound to their specific email address. Sending an old-address code with the new address fails; the first implementation attempt exposed this in three failing focused tests. Explicit mailbox selection corrected that mismatch. The initial failed run is retained as `.local/email-settings-initial.json`; it is not counted as passing evidence.

## Verification scope

`tests/email-identity.test.ts` covers both confirmation orders against actual local Auth/Mailpit, API/Data API/refresh revocation, duplicate address and rollback behavior, soft-deletion exclusion, password-confirmed application completion, no returned or retained confirmation session, administrator MFA persistence, suspended/anonymous denial, cross-account/wrong-mailbox/replayed-code rejection, casing-resistant account budgets, and expired-code/fresh-resend completion. The existing ten identity tests were updated to consume captured codes after the local template change; five additional application-flow tests were added.

Chrome checks verified the web card, pending-address display, disabled empty controls and actual invalid-code feedback. The Expo web renderer was checked at 390×844 with the same pending account and invalid-code feedback. These UI checks do not claim a completed native-device email-change journey. The desktop and mobile browser sessions were signed out, viewport reset, and the disposable account/captured messages removed.

The existing Metro process initially displayed a shared-package resolution error. The workspace package and exports were present; restarting Metro with `--clear` restored the preview without source configuration changes. This establishes successful recovery, not the exact historical cause of its stale resolution state.

Final local verification: **729/729 automated checks across 57 files**, **15/15 focused checks**, TypeScript, web build, mobile lint, and all three JavaScript exports passed. Exact reports and cleanup are in `output/implementation/email-settings-verification.json`. The database remains at 67 migrations; its prior populated restore is separate evidence.

## Remaining acceptance work

The former-address completion notice now has a separate durable delivery and private evidence expiry; see [former-address security notice](former-email-notice.md). Unexpired notices survive account closure and administrator queues label their purpose; production retention and other lifecycle acceptance remain open. Ordinary committed-change mail still uses the current verified profile address. Auth challenges are a separate provider-owned flow. Supersession after either first code and concurrent application confirmations are now covered by [email-change concurrency](email-change-concurrency.md). Explicit cancellation, concurrent request-versus-confirm and direct-provider concurrency still need acceptance. Production Auth configuration, real email delivery and complete Android/iOS device journeys remain release gates. No hosted configuration or real-recipient mail was changed.

## References

- [Supabase updateUser](https://supabase.com/docs/reference/javascript/auth-updateuser)
- [Supabase Auth verification source](https://github.com/supabase/auth/blob/master/internal/api/verify.go): token hashing uses the supplied mailbox, and secure email changes require both tokens.
- [Local Auth email templates](https://supabase.com/docs/guides/local-development/customizing-email-templates)
- [Expo monorepo configuration](https://docs.expo.dev/guides/monorepos)
