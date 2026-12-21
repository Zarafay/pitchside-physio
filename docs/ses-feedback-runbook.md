# SES feedback investigation and recovery

This is an implementation runbook for the local adapter. It is not an authorization to provision infrastructure, enable SES, replay cloud messages or send mail. The running local worker uses Mailpit. No public receipt route exists. A cloud release requires an explicit destination and production readiness review.

## Establish the source before processing

The worker expects one AWS account, region, configuration set, sender identity, SNS topic and SQS queue. It derives these identities from bounded configuration, checks STS account identity, then reads queue/topic attributes and policies. Both service-source policies, managed encryption and the expected six-receive dead-letter target must match before ReceiveMessage runs. An arbitrary SNS-shaped JSON document is not trusted evidence.

A policy/identity verification failure stops the poll before reading messages. Check the intended account and deployed infrastructure through authenticated administrative access. Do not weaken source restrictions or substitute a different topic/queue to make the consumer pass. No provider error payload or credentials belong in application logs or incident tickets.

## Understand the durable records

- `private.email_provider_attempts`: original recipient, content hash, delivery/claim identity, provider scope and one-time provider message ID. Snapshot fields cannot be edited.
- `private.email_provider_receipts`: normalized event facts keyed by topic/SNS message identity. Runtime credentials can insert/read but cannot update/delete these records.
- `private.email_feedback_holds`: queue/message identity, body digest and bounded reason. It deliberately omits raw body and provider diagnostics.
- `private.deliveries`: current email attempt and summarized feedback state for the MFA-admin queue. A receipt for an older attempt can suppress its original address but cannot replace the newer delivery's state.
- `private.email_suppressions`: existing global address suppression, including permanent bounce/complaint. Delivery receipts never remove a suppression. Transient bounce alone does not add one.

Personal exports include only the owner's minimal attempts and receipts. Do not expose queue/topic identities, scope, other users' email addresses or arbitrary provider diagnostics to client applications.

## Interpreting states

| State | Meaning | Safe next action |
| --- | --- | --- |
| accepted | SES accepted the send or emitted a Send fact | Await later provider facts; this is not proof of delivery or reading. |
| delivered | SES reports delivery to the recipient's mail server | Keep the receipt. Do not represent it as a read receipt. |
| delayed | SES reports delay | Investigate sustained delay; do not resend automatically. |
| bounced | A bounce fact exists | Inspect the normalized bounce type; permanent bounce suppresses the original address. |
| complained | Complaint fact exists | Preserve suppression. Later delivery cannot clear it. |
| rejected | SES rejection or rendering failure fact exists | Investigate content/configuration before any separately designed retry. |
| review | Receipt identity or provider identity conflicts | Keep evidence and hold sending. No automatic resolution/replay UI exists yet. |

The current admin attention filter includes failed/ambiguous sends and bounced, complained, rejected or review feedback. The provider-feedback filter includes every summarized provider state. Local Mailpit reconciliation and retry actions remain unavailable for SES records.

## Acknowledgement and redrive

A valid receipt transaction commits its journal, provider binding, suppression and current-attempt projection before DeleteMessage. If DeleteMessage fails, the next receive sees a duplicate receipt and can acknowledge it without creating another receipt or resending mail.

Malformed, mismatched, unknown or conflicting receipts create a minimal hold and remain unacknowledged. Queue redrive is expected to move repeated failures to its DLQ. The template includes a DLQ alarm, but it is undeployed and the local runtime does not poll AWS. Missing acknowledgement or receipt is never grounds for an email resend.

Reprocessing provider feedback and re-sending an email are different operations. Any future replay feature must re-verify source policy, preserve SNS message identity, use the same normalized receipt transaction and audit operator intent. Do not repair evidence by editing attempt snapshots, deleting original receipts, clearing suppression or constructing a new notification from the dead-letter body.

## Hold reasons

| Reason | Investigation |
| --- | --- |
| invalid_envelope / invalid_event | Check bounded format, expected event type and trusted source. Oversized or unsupported records are not acknowledged. |
| unknown_attempt | Confirm retention/deletion history and whether the tagged attempt was ever committed. Do not invent an attempt from the payload. |
| mismatched_attempt | Check original recipient, scope and delivery/claim association. A user's current address is not the send snapshot. |
| invalid_time | Compare send-boundary database time, mail time and event time; five-minute clock tolerance applies. |
| conflicting_receipt | Same topic/SNS message identity has conflicting normalized facts. Preserve the original receipt. |
| conflicting_provider_id | Provider message identity contradicts or collides with a prior attempt binding. Hold for investigation. |

The held-body digest can be compared with a provider record only in a controlled administrative environment. Raw payload retention, access and deletion need approved policy. Normalized holds alone do not preserve all provider diagnostics. HTTP-response identity contradictions currently mark review; dedicated conflict history and a unified investigation UI are still pending.

## Release checks still required

Provision least-privilege runtime IAM and validate the actual queue/topic/configuration-set source policies. Verify sender domain, SPF/DKIM/DMARC and SES production access. Implement SNS subscription-delivery failure redrive as well as consumer DLQ handling. Add approved evidence/hold retention, operator review/replay controls and independent incident alerting. The separate application-event relay and planner are now implemented offline; see [SQS outbox](outbox-sqs.md). Complete channel-delivery worker ownership and runtime activation separately from this feedback queue.

Measure queue visibility, acknowledgement failure, source-policy outage, redrive, throughput, database contention and provider latency using account-backed tests before activation. Current intercepted SDK tests prove local contract behavior, not live IAM permissions, deliverability, operational alert receipt or production scale. Keep hosted links and mobile push/device release validation in the release checklist.
