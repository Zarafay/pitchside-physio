# Mobile foreground updates

Incoming native notifications now invalidate the signed-in app's data without navigating, opening a URL, marking a message read or displaying provider-supplied content. The focused screen reloads from the authenticated API. Returning from the background also refreshes data, even when no push arrived or permission is disabled.

## Behavior

- Only `pitchside.notification.v1` payloads with the current recipient ID and a valid notification UUID can request a refresh. A receipt is an invalidation hint, not proof of ownership or authority. API authorization remains authoritative; explicit notification opens still resolve an owned notification through the API before routing.
- A 500 ms window combines bursts. Sustained arrivals cause at most one invalidation every five seconds, with a trailing refresh. Duplicate notification IDs are ignored for 60 seconds; the cache retains at most 128 IDs.
- Going inactive cancels the timer. Returning active schedules recovery. This coordinator does not initiate background fetches or require a device registration/provider token to recover on resume.
- Session changes invalidate pending work synchronously, before React effect cleanup or secure storage completes. The new session starts with revision zero. Access-token rotation within the same session preserves the scope.
- Main screen loads reject stale responses from a superseded load, navigation or session. Inbox, bookings, job lists, conversations, credentials and current job candidates refresh. Visible booking detail, applications, payer requests and organisation data subscribe to the same revision. Active forms retain their local input; feature refresh waits while that feature is mutating. Message history preserves its current page/target and existing visible-message read rules.
- A failed fetch retains the existing manual-refresh/error behavior; another receipt or app resume can retry. This is not a general offline mutation queue or a guarantee of continuous delivery.

The implementation uses Expo SDK 58's [notification receipt listener](https://docs.expo.dev/versions/v58.0.0/sdk/notifications/). The native adapter removes token, receipt and response listeners on cleanup. Foreground notification presentation remains disabled; background provider payloads remain generic.

## Verification

The current change passed **72/72 tests in eight files**, zero failed suites and exit 0. Fifteen new tests cover native listener wiring/disposal, current-recipient filtering, burst/dedup bounds, background deferral/resume and real session-controller identity boundaries. The same run includes existing mobile session API, device ownership, conversation history and Metro workspace checks. API/shared/web/mobile type checks, Expo lint, web build and Android/iOS/web JavaScript exports pass.

The previous complete regression remains **605/605 across 46 files**, before this change. These counts are not added together or represented as a new complete-suite run. See `output/implementation/mobile-live-refresh-verification.json` for the exact current scope.

On the installed Android debug app, a disposable local account verified:

1. An initially empty inbox displayed a newly inserted API notification after an actual Expo **local notification** receipt, without navigation or pull-to-refresh. The API's text appeared; the supplied notification text/URL did not.
2. A receipt addressed to another account did not reload a second, pending inbox entry. Backgrounding and reopening the app recovered that entry without an addressed push.
3. A search input remained intact after another receipt. A late receipt after sign-out did not restore private UI. No scheduled local notifications remained.
4. Sign-out left zero server sessions. The account, two synthetic inbox entries and their outbox records were removed; the seeded local data was restored.

The native debugger briefly disconnected during backgrounding and reported `Cannot connect to Expo CLI` for the local Metro URL. Reconnecting restored the debugger; the resume update was visible. This development transport warning is recorded rather than treated as production-delivery evidence.

No APNs/FCM delivery, real email, cloud write or deployment occurred. iOS runtime, physical-device receipt/background/cold-open behavior, release signing, continuous provider dispatch and authenticated asynchronous provider feedback remain separate release gates.
