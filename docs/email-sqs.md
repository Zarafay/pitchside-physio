# Durable email dispatch through SQS

This internal adapter is implemented locally. The running API and worker still use PostgreSQL polling and Mailpit; SES and SQS SDK calls in verification are intercepted with synthetic credentials. No AWS resources or real emails are created by these tests.

## Ownership and identity

Migrations 55–56 add `private.email_publications` and an immutable email queue binding on deliveries. A queue-bound delivery also pins SES account, region, configuration set and sender domain. The local email claimer excludes these records. Queue enlistment and local claims lock the same delivery row; the runtime must deliberately select a transport when cloud activation is eventually authorized.

Each pointer contains only a versioned kind, delivery UUID and publication UUID. It never carries a recipient address, notification body or credential. The SQS adapter shares source verification with the outbox planner: exact STS assumed role/account, queue ARN/policy, standard queue, encryption, visibility and dead-letter destination. Publisher and consumer use distinct roles. The email queue is a separate queue from event planning.

## Publication and delivery attempts

Each publication identifies one delivery attempt. SQS publishing has its own six-attempt budget, 60-second claim lease, random claim token, single-use send boundary and bounded retry backoff. A lost SQS response can republish the same pointer; this does not authorize another email attempt. Six failed publications hold the delivery and emit a scoped operations incident. Admin queues distinguish publication attempts from actual email attempts.

The consumer commits a delivery claim and records that claim on the publication before any network call. Duplicate copies cannot reuse the publication to claim another send. `deliverClaimedEmail` remains the only send path, including current account/resource/preference/suppression checks, pinned sender, durable attempt snapshot, provider preparation and the final send boundary. No database transaction is held open across SES IO.

The original email lease recovery handles both workers. A crash before the send boundary permits a new attempt after backoff; its new publication has a different identity. A crash after the boundary becomes ambiguous and requires provider evidence. Explicit retryable SES rejection gets a new attempt, bounded at six. A timeout, lost acceptance response or unknown provider result never authorizes an automatic resend. Verified SES feedback can reconcile acceptance through the existing immutable attempt journal.

Queue acknowledgement happens only after a durable accepted/retry/suppressed/failed/ambiguous result and consumed publication receipt, or an already durable duplicate/stale/held outcome. Delete failure may redeliver safely. A live delivery claim or row contention delays acknowledgement. Invalid/foreign/deleted pointers remain unacknowledged for DLQ investigation. Database finalization failure leaves the queue copy available; the next copy inspects the durable delivery state rather than repeating a send.

## Administration and recovery

The admin delivery projection exposes a queue flag, publication status and publication attempt count, without scope, ARN, provider receipt handle or recipient snapshot. MFA and role guards remain server enforced. SES retry stays disabled in the local API, including definitely failed queue publications: operator-controlled provider review/redrive remains a release task. Queue-owned attempts cannot be reset or bindings switched to Mailpit.

The backup verifier compares email publications, immutable binding state, indexes and triggers using the same exported database snapshot as the dump. Restoring database state is essential: queue pointers alone cannot reconstruct authority to send.

## Activation work remaining

The reviewed CloudFormation artifact includes a separate email queue/DLQ, TLS policy, alarms, separate publisher/consumer queue permissions, and disabled SES sending. It is not deployed. Existing IAM roles, runtime trust/compute, SES permissions and verified identity/DNS, production access, feedback worker deployment, queue redrive runbook, production origin/links, alarms and live provider validation are still required. Mobile APNs/FCM delivery is a separate pending transport. Local verification does not establish provider deliverability or exactly-once physical email.

Design references: [SQS duplicate delivery](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/standard-queues-at-least-once-delivery.html), [SES SendEmail response and errors](https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_SendEmail.html). The database ownership and ambiguous-send policy are application design decisions based on those provider contracts.

The [supervised runtime](notification-worker-runtime.md) now binds downstream email during outbox fanout and runs queue-scoped email recovery independently of polling. Internal runtime composition is verified offline; cloud activation and the release gates above remain open.
