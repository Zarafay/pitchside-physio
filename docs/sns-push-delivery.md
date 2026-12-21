# Per-device push dispatch

The internal push planner, worker and AWS SNS adapter are implemented and tested locally. The normal runtime still uses PostgreSQL polling/Mailpit and leaves push unsupported. No SNS application, endpoint, subscription or real notification was created. Local SNS construction requires an intercepted SDK request handler.

## Delivery model

`planPush(deliveryId, providerScope)` expands an existing push intent into at most 20 currently eligible device jobs in one transaction. Each job binds the parent notification, recipient, device, original session, token hash and immutable provider scope. Replanning cannot duplicate a device job or replace its provider. A device added later does not receive an old planned batch.

Each device has its own claim, 60-second lease, preparation fence and six-attempt budget. Two workers cannot claim the same job or dispatch the same claim twice. Claims, completion and recovery lock the parent before its children, matching account cleanup; locked parents are skipped during claim/recovery. The parent delivery summarizes its children; its status does not substitute for their leases. Failure or uncertainty takes precedence in the summary even while another device is pending, so operators see the problem promptly. Email retains its separate parent-lease requirement.

Before endpoint preparation and again immediately before the send boundary, the worker checks current account access, global push preference, active session, admin MFA where applicable, device permission/expiry, token hash and revision. It reuses the current business-resource audience checks used by email, but an email bounce or email-only thread mute does not disable independently enabled push. A token or account/session change suppresses the old job.

Preparation verifies AWS identity, creates or finds the token's endpoint and reads it back. No database transaction is held during provider I/O. The final device checks and immutable attempt record commit before Publish. Token invalidation only disables the exact revision/session/token that produced that failure; a newly rotated registration survives a late response.

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> sending: claim and lease
  sending --> suppressed: account or device changed
  sending --> accepted: provider message ID recorded
  sending --> queued: explicit rejection or pre-send expiry
  sending --> failed: permanent failure or retry budget exhausted
  sending --> ambiguous: uncertain acceptance or post-send expiry
```

Queued retries use bounded exponential backoff. SDK retries are disabled. A timeout, server error, missing message ID, send-result persistence failure or crash after the committed send boundary is held as ambiguous, with no automatic replay. An expired pre-send claim can be reclaimed. Terminal failed/ambiguous batches emit one administrator incident; an incident's own delivery cannot create an incident loop. The administrator's existing email-retry endpoint rejects push jobs.

## SNS and mobile payload contracts

Configuration pins the AWS account/region and exact GCM and APNS/APNS_SANDBOX application ARNs. STS is verified for each attempt. Returned endpoint ARNs must be under the selected application; endpoint attributes must match the token and be enabled. The adapter never overwrites endpoint tokens or blindly re-enables a disabled endpoint.

Only a generic title/body and versioned notification/recipient UUIDs leave through push. There are no message contents, names, financial amounts, booking details or caller-provided URLs. Android uses an FCM v1 payload, the `pitchside-updates` channel, a notification-specific tag and a remaining-lifetime TTL capped at 300 seconds. iOS uses an alert payload, the fixed app bundle topic and the remaining-lifetime TTL for its exact Apple environment. The mobile client resolves an owned notification through the API before navigating. Installed Expo source supports direct FCM data and APNs custom payloads; actual provider-to-device receipt remains unverified.

The implementation follows AWS's [FCM v1 payload format](https://docs.aws.amazon.com/sns/latest/dg/sns-fcm-v1-payloads.html), [direct endpoint Publish API](https://docs.aws.amazon.com/sns/latest/api/API_Publish.html), [endpoint attribute contract](https://docs.aws.amazon.com/sns/latest/api/API_GetEndpointAttributes.html) and [endpoint lifecycle guidance](https://docs.aws.amazon.com/sns/latest/dg/mobile-platform-endpoint.html). Native registration and direct-provider support are documented by [Expo](https://docs.expo.dev/push-notifications/sending-notifications-custom/).

## Administrator and recovery evidence

Admin → Deliveries shows safe counts of registered delivery targets, provider acceptance, pending jobs, failures and uncertain results. It does not expose tokens, installation proofs, provider endpoint ARNs or session IDs. Provider acceptance is explicitly distinguished from device delivery. MFA-protected Chrome desktop and 390px checks verified a two-device mixed outcome and a two-device accepted batch; no unsafe resend action was offered.

The actual restricted `pitchside_api` database role planned and dispatched four offline jobs. Populated backup restore compared full job/attempt digests, indexes and immutable triggers in a consistent database snapshot. Tests additionally cover real AWS SDK serialization, identity mismatch, token mismatch, disabled endpoints, concurrent claims, late device changes, six-attempt bounds, lease recovery, persistence failure, admin authorization, immutable evidence and incident deduplication.

See `output/implementation/push-delivery-verification.json` for final totals and exact verification scope.

## Remaining activation requirements

Cloud activation still needs an explicitly requested hosting destination, scoped IAM, the correct Android Firebase application and Apple application/environment, verified credentials, continuous queue/runtime wiring, account-backed feedback validation, endpoint lifecycle event ingestion and cleanup/reconciliation, operational monitoring and controlled operator resolution of held attempts. Accepted SNS publishes are not proof that FCM/APNs or a device received them.

The internal [authenticated delivery-feedback pipeline](push-feedback.md) is now implemented offline. Distinguish application lifecycle events from delivery logs. SNS application events report endpoint changes and permanent delivery failures; delivery status logs describe the handoff to the platform push service. A success log is therefore not a device-read receipt. Feedback ingestion must authenticate the source, match the original provider message ID and endpoint, discard raw token/provider-response content from application logs, and avoid revoking a newer device revision. See [application events](https://docs.aws.amazon.com/sns/latest/dg/application-event-notifications.html) and [delivery status logging](https://docs.aws.amazon.com/sns/latest/dg/sns-msg-status.html).

The worker needs `sns:CreatePlatformEndpoint` only for the two pinned applications and `sns:GetEndpointAttributes`/`sns:Publish` only for endpoints under those applications. It does not need topic broadcasting, SMS, endpoint deletion, attribute writes or application credential access. Identity checks do not replace deployment-time IAM validation. No cloud policy was applied in this checkpoint.

Foreground inbox refresh on receipt and app resume is now implemented and verified on Android with locally scheduled notifications; see [mobile foreground updates](mobile-live-refresh.md). Actual provider receipt, cold/background opens, physical Android/iOS behavior, permission changes while backgrounded and signed production builds remain release gates. There is also an unavoidable interval between a committed authorization check and an external provider accepting a send; generic lock-screen text and recipient-bound navigation limit exposure after a simultaneous logout/account switch.

[Durable push freshness](push-freshness.md) now snapshots an original-event expiry, rejects expired planning/dispatch, discovers fresh intents through a partial index and suppresses expired unsupported intents in bounded batches. SNS receives only the remaining TTL, including the correct Apple sandbox attribute. Production activation, operator reconciliation, capacity and load validation remain outstanding.

The [supervised push runtime](push-worker-runtime.md) now provides bounded continuous planning, dispatch, expiry and lease recovery plus per-intent planning backoff. Its local verification uses intercepted SDK traffic; no cloud worker is deployed or enabled.
