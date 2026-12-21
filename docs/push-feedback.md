# SNS mobile push feedback

The internal feedback path now accepts delivery observations from pinned SNS mobile applications, through an isolated CloudWatch log forwarder and a dedicated SQS consumer. It is implemented and tested locally with intercepted AWS SDK HTTP. No AWS resource, endpoint, real push notification or public deployment has been created. The normal local worker remains PostgreSQL polling and Mailpit; push activation remains disabled.

```mermaid
flowchart LR
  SNS[SNS application delivery logs] --> CW[Four pinned CloudWatch groups]
  CW --> L[Isolated Lambda: validate and redact]
  L --> Q[Dedicated encrypted SQS queue]
  Q --> W[Role and policy verified consumer]
  W --> DB[(Immutable receipts and device jobs)]
  DB --> A[Admin delivery diagnostics]
  Q --> DLQ[Held or exhausted messages]
  L -. failed asynchronous invocation .-> S3[Restricted encrypted failure archive]
```

## Meaning and matching

SNS Publish acceptance, FCM/APNs service acceptance, and delivery/read on a phone are separate observations. A successful SNS delivery log confirms the service handoff, never a read receipt. Admin → Deliveries shows service-accepted, failed and review counts alongside the original per-device dispatch counts. The Feedback filter includes these batches. No resend action is offered for failed or contradictory push feedback.

The consumer requires the original immutable attempt's provider message UUID, sender scope and application endpoint. If the log includes a token, its SHA-256 must match the original job. It also checks publication/log times and the current job's provider identity. When the Publish response was lost and its message ID is unknown, endpoint/time similarity is insufficient: the observation is held instead of guessed. Receipts cannot be updated by the runtime role. Account/parent deletion cascades safely.

Duplicate log identities are idempotent. Different outcomes for the same attempt, or changed content under an existing log identity, put the job in review. Review is sticky. Failure does not initiate another Publish. An explicit FCM `UNREGISTERED` or APNs `Unregistered` observation can disable only the exact original device revision, session and token hash; missing tokens, unrecognised diagnostics, contradictions and newer registrations cannot revoke the current device.

## Authentication and sensitive data

There is no public feedback webhook. CloudWatch Lambda invocation permission is restricted to the configured account and exact log groups. A log's `owner` field alone is not authentication. The forwarder and consumer independently verify STS assumed-role identity, region/account, queue ARN, encryption, visibility/redrive settings and mandatory queue-policy Deny clauses. The consumer cannot send messages and the forwarder cannot consume them. Account administrators and principals able to replace IAM, Lambda code or queue policies remain part of the trusted administration boundary; offline tests cannot establish their real account policies.

The forwarder accepts bounded gzip envelopes, maps valid records to a strict versioned schema, and replaces malformed individual records with a digest. It never writes raw native tokens or upstream diagnostic text to the application database, ordinary feedback queue or its own logs. Source SNS CloudWatch logs inherently contain provider data and may contain tokens: restrict access and retention before enabling logging. Forwarder failures use a fixed error message.

The prepared template also retains exhausted asynchronous Lambda invocations in a separate encrypted, public-access-blocked S3 bucket with seven-day expiration. **That archive contains the original sensitive CloudWatch event**, not the redacted queue record. Only an isolated existing recovery role receives object-read access; the regular consumer receives none. Do not export archive bodies into tickets or application logs. Recovery requires review, bounded replay through the same normalizer and receipt deduplication; an operator recovery command is not implemented. The archive's retention/deletion policy preserves evidence on stack replacement and is not an indefinite retention promise.

The SQS consumer acknowledges only after the database transaction commits. Commit failure, unknown attempts, invalid observations or conflicting evidence remain unacknowledged. Other valid messages in the same batch continue. Six unsuccessful receives move a message to the feedback DLQ. A lost SQS acknowledgement safely replays the committed receipt. Neither DLQ redrive nor sensitive archive replay is automatic.

## Prepared AWS artifacts

`infra/aws/push-feedback.template.json` contains an encrypted queue and DLQ, separated forwarding/consumer policies, four exact CloudWatch subscriptions, restricted invocation permissions, Node 24 ARM64 Lambda, asynchronous failure archive, and queue/Lambda/forwarding alarms. It requires existing SNS applications, enabled delivery logging and four existing success/failure log groups, an operations topic, separate existing consumer/recovery roles and a versioned artifact object. Choose a 100% SNS success sample rate if complete success observations are required; absence of a log is never a failure or delivery proof.

Build the isolated ZIP locally with `node scripts/build-push-feedback.mjs`. The script bundles the AWS SDK, checks that database/local-credential loaders are absent, writes a SHA-256 report under ignored `.local/`, and performs no upload. The handler exports from `index.js` with CommonJS packaging. CloudFormation lint and a local package import validate structure, not live IAM, subscription permissions, provider responses, alarm metrics or service quotas. Continuous consumer startup and deployment are separate unfinished work.

Before activation, verify actual emitted log formats, all configured metric dimension combinations with a controlled failure, subscription delivery/retry behavior, recovery-role separation, S3 destination writes, archive expiry, receipt lag, SNS success sampling, IAM simulation and real Android/iOS credentials. Confirm provider log retention and operational recovery access. No hosted application can be started by the current local API configuration.

## Verification boundary

Focused regression covers normalisation/redaction, source isolation, actual SDK serialisation, duplicate/concurrent observations, conflicting outcomes, unknown IDs, token rotation, immutable receipts, real restricted-database-role application, safe admin projections, parent deletion, partial forwarding, acknowledgement loss and deferred COMMIT rollback. Whole-suite totals, browser observations and populated restore results are recorded in `output/implementation/push-feedback-verification.json` after those checks complete. They do not establish real FCM/APNs delivery or native iOS operation.

## Primary references

- [SNS mobile delivery status and example log format](https://docs.aws.amazon.com/sns/latest/dg/sns-msg-status.html) distinguish publish time and service handoff.
- [SNS application events](https://docs.aws.amazon.com/sns/latest/dg/application-event-notifications.html) describe endpoint lifecycle events, which remain a separate integration.
- [CloudWatch subscription envelopes and permissions](https://docs.aws.amazon.com/AmazonCloudWatch/latest/logs/SubscriptionFilters.html) define the base64/gzip input and invocation boundary.
- [FCM error codes](https://firebase.google.com/docs/cloud-messaging/error-codes) define explicit registration failures.
- [Lambda asynchronous retries](https://docs.aws.amazon.com/lambda/latest/dg/invocation-async-error-handling.html) explain why successful submission to Lambda does not guarantee completed forwarding.
- [Lambda failure destinations](https://docs.aws.amazon.com/lambda/latest/dg/invocation-async-retain-records.html) document sensitive request retention and destination-delivery failures.
- [CloudWatch Logs metrics](https://docs.aws.amazon.com/AmazonCloudWatch/latest/logs/CloudWatch-Logs-Monitoring-CloudWatch-Metrics.html) define forwarding-error dimensions; these still need account-backed validation.
