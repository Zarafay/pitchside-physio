# Native notification devices

The Android/iOS client now has explicit permission, registration, refresh, remote-disable and notification-open handling. This is local lifecycle implementation, not evidence of APNs/FCM delivery. The server still reports `delivery_configured: false`, and push deliveries remain unsupported in the local worker. Inbox and Mailpit email continue independently.

## Binding and authorization

Each installation creates a random UUID and 256-bit secret in native SecureStore, using device-only storage accessibility. Only the secret's SHA-256 hash is stored by the server. Native FCM/APNs tokens are private backend data and are omitted from device-list responses and audit metadata. Web rendering cannot request native registration.

`POST /api/v1/devices` requires verified authentication, an active account, installation proof and explicit `enable` or `refresh` intent. Administrators additionally require current verified AAL2. Registration locks the profile and live Auth session before writing. An installation cannot change its proof or platform. A token already held by another installation is rejected instead of transferring ownership through an upsert.

Explicit enable with the original installation proof may move a physical installation to another signed-in account. Background refresh requires the same account, session, enabled state and revision. Remote disable increments that revision and clears the session, so a delayed refresh cannot undo it. Registration expires after 30 days and each account is limited to 20 enabled registrations. These are provisional operational limits.

Auth session deletion disables its bound devices transactionally. This covers logout and session revocation through account/password workflows. Legacy records without installation proof are disabled. No mobile client can read the private table through Supabase's Data API.

## Native behavior

The Android notification channel is created before requesting permission. Native permission is requested only after the user presses Enable. Denial remains denial even when Android permits another request. Permission status is refreshed after token errors, so granted permission is not incorrectly displayed as undetermined when provider setup is absent.

Foreground activation and token changes refresh existing bindings; they never enable a remotely disabled registration or a registration belonging to a different sign-in. Token listeners use the supplied token without recursively requesting another. Account-generation guards discard work from an old session. Network failure leaves the next foreground activation available to retry.

Notification-open payloads must contain the expected versioned kind, the current recipient ID and a notification UUID. Payload links are ignored. The app fetches that notification's link from the authenticated API, which checks ownership, then applies the shared internal-route mapping. Foreground provider payloads do not display private content. Future background notification payloads must also remain generic.

## Verification and release boundary

The API tests cover proof/token theft rejection, deliberate installation transfer, concurrent registration, token rotation, stale revisions, remote disable, logout, direct Auth session revocation, administrator MFA, suspended users, private-table access and notification ownership. Pure client tests cover permission denial, missing providers, revocation, session changes, token listeners and payload validation.

The rebuilt Android API 36 emulator app was exercised through the actual OS permission dialog, both denial and allowance. It displayed the missing-provider message, accurately refreshed granted permission, disabled synthetic Android and iOS registrations, refreshed the device list and signed out. Database read-back confirmed both disabled, revision 2 and no session binding. The iOS registration test was performed from Android; it is not an iOS device test. Temporary accounts and registration fixtures were removed.

Android debug compilation/installation, Android/iOS JavaScript exports and iOS prebuild are separate evidence. Full Xcode, CocoaPods, iOS runtime, physical devices and signed builds remain outstanding. APNs/FCM credentials, authenticated provider dispatch, invalid-token handling, per-device delivery receipts/retry policy and cold/background delivery testing remain necessary. Before any future dispatch, recheck active account, preferences, session, device revision and expiry. No cloud push was sent and no public deployment was performed.

See `output/implementation/push-devices-verification.json` for the final regression and populated restore results.

The subsequent [SNS dispatch checkpoint](sns-push-delivery.md) implements internal per-device planning, provider acceptance/retry handling and synchronous invalid-token revocation offline. Continuous activation, asynchronous feedback and real-device delivery remain pending.

The [foreground updates checkpoint](mobile-live-refresh.md) adds account-bound receipt batching and app-resume recovery. Android's actual local-notification listener refreshed the inbox from the API, ignored a foreign recipient and preserved input. Current validation is a 72-test targeted run plus native UI checks and exports; the earlier full-suite counts remain separately scoped.
