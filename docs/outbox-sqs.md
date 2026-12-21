# Transactional outbox through SQS

The local code now includes an internal SQS relay and recipient-planning consumer. The running API still selects local PostgreSQL polling and Mailpit. No AWS account was contacted, no queue was provisioned and no real email was sent. Local SDK construction requires an explicitly intercepted HTTP handler and synthetic credentials. This is a verified implementation boundary, not an enabled production worker.

## Data and authority

Business changes and `private.outbox` rows already commit together. Migrations 53–54 add immutable queue binding and `private.outbox_publications`. Each publication belongs to one event, manual replay generation and fanout attempt. Queue bodies contain only a versioned kind, event UUID and publication UUID. They contain no recipient list, message text, document content, session token or private event metadata.

The source is an exact region/account/queue tuple. Once bound, an event cannot silently switch queue or fall back to local fanout. Local polling and queue enlistment lock the same event row, so only one can take an unbound event. Queue-bound events are excluded from local polling. Future runtime activation must choose the intended relay instead of running competing local and SQS planners over unbound work.

The SDK adapter requires separate publisher and consumer assumed roles. It verifies STS account/role, queue ARN, source policy, standard-queue mode, encryption, 120-second visibility and six-receive dead-letter target before SendMessage or ReceiveMessage. Explicit queue-policy denies prevent other principals from sending or consuming even if broader identity grants exist. The template references existing dedicated IAM roles and attaches only queue-scoped permissions; role trust, compute and deployment are still outside this artifact.

## Publication and crash recovery

The relay claims one committed event under an event → publication lock order, then releases database locks before network IO. Claims use a random token and 60-second lease. The send boundary is fenced against duplicate invocation of the same claim. The first possible send remains recorded across retries, so an earlier accepted queue copy remains valid evidence.

An uncertain SendMessage result may safely republish the same pointer because recipient planning is idempotent and contains no external email send. Automatic SDK retries are disabled; the durable retry loop uses bounded backoff. Six failed publication attempts, including expired sixth claims, hold the event for review and emit one scoped operations incident when appropriate. The existing MFA-admin replay endpoint requires a reason, records an audit event and increments the generation. Prior-generation queue copies cannot execute the new generation.

A late publisher response cannot replace a consumer's committed result or a newer publisher claim. Published-but-unconsumed events do not prevent the relay from finding later due work. A failed fanout attempt retains its own durable backoff and the next relay pass creates a publication for the next fanout attempt.

## Consumption and acknowledgement

The consumer receives one message at a time. It validates the bounded pointer against private database records, exact queue scope, recorded send boundary and current replay/fanout generation. The event row lock provides ownership; SQS visibility is not treated as a database mutex.

Recipient planning runs through the same `fanoutEventBatch` as local polling, including current account, conversation, organisation, booking and scheduled-event guards. Inbox and channel-intent writes, event progress and publication consumption commit together. Partial fanout rolls back to the existing event savepoint and records bounded retry/dead-letter state. A failure to record consumption rolls back the entire transaction, including inbox writes.

Only committed applied, duplicate, stale or held outcomes are acknowledged. An acknowledgement failure can redeliver safely. Locked or not-yet-due records remain unacknowledged with a visibility delay. Malformed, unknown/deleted and mismatched pointers remain unacknowledged for queue redrive and investigation. There is no public endpoint accepting queue bodies. Missing database records are not reconstructed from queue data.

This stage plans durable email/push intents. It does not send SES email while holding the event lock. Hosted channel-delivery scheduling, worker activation, push providers and provider-backed validation remain separate work. No exactly-once physical email guarantee is made.

## Administrator recovery

The outbox queue exposes safe publication status/attempt counts separately from recipient-planning attempts. Queue ARNs, scope and provider receipt handles are omitted. A held event can be replayed only by a current MFA-verified administrator with a reason; requester, practitioner, anonymous and password-only administrator calls are denied.

Resolve the cause first, then use the audited event replay. Do not replay accepted email just because its event queue copy is duplicated or an acknowledgement was lost. Unknown/invalid SQS DLQ messages need a future controlled inspection/reconciliation workflow; the application replay endpoint does not perform arbitrary cloud DLQ redrive. Explicit source policies intentionally do not grant a broad operator bypass.

## Restore consistency

The backup verifier now exports one read-only repeatable-read PostgreSQL snapshot. `pg_dump --snapshot` and source verification use that same snapshot, then compare it with the isolated restored database. This avoids comparing a dump with later live-worker changes. Publication records, queue bindings, digests, indexes and immutable triggers are included. A concurrent synthetic writer was used during validation. Hosted backup retention, object-storage recovery and production RTO/RPO are still unverified.

## Validation and remaining gates

Twenty focused tests exercise real local PostgreSQL/Auth/API with intercepted AWS SDK requests: committed/uncommitted events, minimal payloads, local/queue ownership, duplicate publishers/consumers, lost publish response, acknowledgement failure, expired claims, commit rollback, current recipient state, fanout retries, six-attempt hold, audited replay, source-policy mismatch, real restricted runtime grants and queue progress beyond a full batch. Admin Chrome verification and populated restore evidence are recorded separately from automated assertions.

Before release, provision actual role trust and compute, wire the continuous relay/consumer runtime with shutdown/monitoring, implement channel-delivery queue ownership, approve queue/evidence retention and operating procedures, add controlled DLQ inspection/recovery and independent alerts, and validate IAM, queue outages, latency, visibility extension and load with the chosen account. The local CloudFormation template passes `cfn-lint`; static validation does not prove live permissions or service behavior. All existing SES, payment, native-device and business-policy release gates remain applicable.

Sources: [AWS transactional outbox](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/transactional-outbox.html), [SQS duplicate delivery](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/standard-queues-at-least-once-delivery.html), [SQS visibility](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-visibility-timeout.html), [IAM principal ARN context](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_condition-keys.html#condition-keys-principalarn), [SQS least privilege](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-least-privilege-policy.html).

## Email queue implementation

The separate internal email relay/consumer is now implemented; see [Email dispatch queue](email-sqs.md). It uses the shared source-verified SQS adapter and the existing fenced SES sender. Runtime activation, live AWS validation and push workers remain pending.

The [supervised runtime](notification-worker-runtime.md) requires an explicit downstream email queue for its outbox consumer and binds emails in the same fanout savepoint, including address-only invitations. The standalone local fanout contract remains Mailpit-based; cloud runtime activation remains disabled.
