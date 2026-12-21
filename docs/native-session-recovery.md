# Native session recovery

The Android/iOS client now shares one session controller and one HTTP client across its screens. Supabase Auth and the API remain the identity/authorisation authority. The controller stores only access and refresh credentials in native SecureStore; the release browser renderer keeps them in memory. Local development Expo previews on loopback origins now retain the same two-token projection in tab-scoped sessionStorage so a reload restores the session. The adapter is disabled for non-development builds, remote page/API hosts and credential-bearing URLs. It is not a replacement for the desktop website’s HttpOnly cookie authentication.

Every mobile HTTP request explicitly uses `credentials: "omit"`. This matters because the installed React Native XMLHttpRequest implementation enables credentials by default, while its fetch adapter disables them only for explicit omission. Anonymous, authenticated, refresh and logout requests must not silently reuse a native cookie jar. Native refresh requires its explicit body token and does not fall back to a cookie; logout gives the explicit bearer header priority, consistent with API identity resolution. A failing two-account test reproduced the previous wrong-account refresh with a conflicting cookie before these corrections.

## Account boundaries

Explicit sign-in, MFA completion and sign-out advance a session generation before storage operations finish. The navigation stack remounts at that boundary, clearing screen-local private data, form contents and cached account views. Profile state is associated with the same generation. Requests capture their starting generation and reject late results from an earlier account, including refresh results. A routine refresh keeps the generation stable so it does not reset a user's current task.

Native storage reads and writes are serialized. Legacy two-token records remain supported, unknown metadata is discarded, and malformed records are removed. A platform read error keeps the app on a retry screen without deleting recoverable credentials. A failed write/delete clears in-memory access and blocks application navigation until secure cleanup succeeds. A slow restore or write cannot publish an older account after logout.

Expo documents that [SecureStore reads/writes can fail and platform persistence varies](https://docs.expo.dev/versions/v58.0.0/sdk/securestore/). The app handles these failures; it does not claim that a failed platform delete has removed the underlying record. Real iOS keychain, device-lock/biometric changes, restored backups and hardware keystore failures still need device validation.

## Network and refresh

Simultaneous rejected authenticated requests share one refresh operation. Requests that receive an older 401 after rotation reuse the already refreshed credentials. At most one authenticated replay follows a 401. Invalid public login credentials do not trigger a session refresh.

Rate-limit, transport and server failures during refresh preserve credentials for retry. Rejected refresh credentials, continued unauthorised application access and an account-level `/v1/me` denial clear the session. Ordinary action-level permission denials leave the account signed in. A request has a 20-second deadline including body consumption. A timed-out or disconnected mutation is not automatically replayed; the UI asks the user to check its status before retrying, since the server may already have committed it.

The API now distinguishes known terminal refresh errors from provider failures, using [Supabase's structured error classes and codes](https://supabase.com/docs/guides/auth/debugging/error-codes). Known missing/used/expired refresh sessions return 401, provider rate limits return 429, and transient or unknown failures return a sanitised 503. The previous endpoint mapped all provider failures to 401, which could erase a valid native session during an outage. Tests exercise the actual helper with returned and thrown SDK failures and verify that the native controller preserves credentials for an upstream outage.

## Sign-out

Sign-out clears private UI and queues native credential removal immediately, while requesting server revocation. Network failure does not leave the private screen open. If server sign-out cannot be confirmed, a notice explains the remaining server-session uncertainty. Native credentials are not retained for a background revocation retry. A storage deletion failure instead displays the blocking cleanup screen. These are distinct failures and neither is presented as confirmed server revocation.

The API checks both returned and thrown Supabase logout errors. It returns a sanitised 503 if revocation cannot be confirmed, rather than acknowledging success. Successful local logout still revokes only the selected session; independent sessions remain active.

## Evidence

`tests/mobile-session.test.ts` exercises corrupt/unreadable storage, serialized writes, stale startup/read/refresh responses, simultaneous refresh, account versus action denials, transient errors, deadlines including partial bodies, no automatic ambiguous-write replay, and local/remote sign-out failure combinations. Storage and network faults in those tests use controlled adapters; they are not claims of real keystore hardware failure.

`tests/mobile-session-api.test.ts` uses real local Auth/API/PostgreSQL for concurrent rejected-token refresh, exact-session logout, restored revocation and account suspension. Provider logout failure redaction is tested against the actual revocation helper with controlled SDK failures. The final aggregate result is recorded in `output/implementation/native-session-verification.json`.

On the installed Android API 36 emulator, native owner login worked with the keyboard open. During a 45-second pause of the verified local API process, sign-out immediately removed the private screen, reached its 20-second timeout and displayed the server-revocation notice. The same API process was automatically resumed. A fresh JavaScript reload read SecureStore and stayed signed out. Admin sign-in then required TOTP, accepted the valid synthetic code, restored the verified admin profile after another reload and signed out normally. React Native DevTools showed no warning/error in the checked session. Five disposable QA accounts, their fixture records and one matching local email capture were removed. After the cookie refinement, another disposable account completed native login, correct-profile display and logout; a database query confirmed zero remaining server sessions before its cleanup.

These checks use the existing debug APK with current JavaScript loaded from local Metro. They do not constitute an iOS build, a new signed Android release, physical-device certification or full offline mutation reconciliation. No hosting, real email, payment or cloud mutation was performed.

## Local browser preview and credential destinations (2026-12-08)

The preview storage key includes the API origin/path, and storage operations use the same serialized controller as native storage. Read failures block access for retry; corrupt records are removed; write/delete failures clear in-memory access and block navigation. Logout removes the preview record before the server request finishes. Browser storage remains JavaScript-readable and is restricted to local development; native SecureStore and cookie omission remain unchanged. sessionStorage is scoped by origin and tab and survives page reloads; an opener may initially copy it ([MDN](https://developer.mozilla.org/en-US/docs/Web/API/Window/sessionStorage)). Server session validation remains authoritative.

Credential-owner review, information-request, expiry and eligibility notifications now target `/profile?section=credentials`. Both web and app select Credentials from that URL; changing profile tabs clears/updates it, and sign-in preserves the destination. Migration187 repairs retained owner inbox links without emitting new events or resending email. Already delivered static email bodies are not rewritten.

Evidence: `output/implementation/session-routing-verification.json`. 88 focused tests pass, with web build, API/web/mobile types and Expo lint. Browser checks cover local-preview login→reload, actual credential notice→Credentials, tab switching and logout→reload; desktop sign-in return and actual notification navigation also open Credentials. Native device persistence was not rerun in this increment.
