# Notification capacity and work classes

Discovery and optional reminders have independent planning and delivery capacity from essential notifications. Migration 147 classifies `job.match_found`, `replacement.match_found`, `advert.match_found` and `review.requested` as discovery work. Other catalog entries, including messages, security, payments and operational alerts, are essential. Unknown events default to essential and still fail the existing catalog validation; they cannot silently become low-priority mail.

The classification is checked against every catalog entry by a maintained test. If the SQL classifier changes for an existing event type, rebuild its expression index in the same migration. Changing the catalog alone is insufficient.

Use `npm run dev:isolated` to start the local API, watched worker process and website together. The API explicitly uses external worker mode. Its health response says `external-unobserved`; the independent durable monitor is the evidence for worker health. The current local environment uses this separation.

The local daemon has separate `notifications` (essential) and `notifications-discovery` tasks. Their asynchronous cycles and health receipts are independent. Both use bounded recipient batches, exact account/recipient checks and the same replay protections. Local SMTP and cloud email publishers filter by the authoritative event type, not a caller-supplied notification label. Push planning and dispatch accept the same work-class filter.

For future AWS activation, `notificationLaneConfigurations` validates two outbox queues, two email queues, their separate dead-letter queues, and eight distinct publisher/consumer roles in one account/region. Each stage belongs in its own process with its own connection pool and role. Version 2 database scopes include the work class, so class-specific transports cannot consume one another's records. Existing version 1 records retain their identity for compatibility; a generic version 1 publisher must not compete for new unbound work during a class-specific rollout.

The review-only CloudFormation foundation accepts `WorkClass` and names its queues, logs and feedback resources accordingly. Two separately configured stacks are needed. No stack has been created or deployed. The template does not provision worker compute or reserve SES sending quota. The default supervised notification cadence is 25 ms; consumers use provider long polling. This operational setting needs deployment-specific capacity/cost validation.

AWS demonstrates priority handling with separate queues in its [SQS sample](https://github.com/aws-samples/sqs-priority-queues). Separate application queues alone cannot reserve account-wide email capacity: [SES sending limits](https://docs.aws.amazon.com/ses/latest/dg/manage-sending-quotas.html) are regional account limits. A durable quota budget that leaves capacity for essential and Supabase Auth mail remains required before making a production isolation claim.

## Local acceptance

`tests/notification-load.test.ts` creates 5,000 eligible synthetic practitioners, then uses the actual job-post API to publish the matching event. While fanout is running, four authenticated actors submit 100 distinct messages concurrently, 20 identical signed Stripe fixtures reach the actual webhook, and the owner password-confirms another session's revocation. A password-reset request must also produce a real local Auth email. The payment processor must capture once and confirm the booking; each released message must produce its eligible inbox entry.

A separate child process uses the actual restricted database login and the maintained supervised queue runtimes. AWS SDK requests terminate in memory. Both essential and discovery email submissions receive equal 100 ms simulated provider delay; the runtime's default cadence is used. Existing API/Auth/message limits remain enabled. Measurements include read/message/callback HTTP latency, essential planning and observed provider acceptance. The test checks the proposed 99% planning within 10 seconds and email submission within 60 seconds targets. Event creation is a transaction timestamp and provider acceptance is sampled, so these are explicitly bounded local observations, not production commit-to-device SLAs.

The run ends with 5,000 inbox records and all essential emails accepted while bulk email backlog remains. Bulk delivery is deliberately not claimed complete by this test. The separate fanout crash/replay acceptance remains applicable. Stalled-discovery, mixed-class configuration, incorrect binding, current permissions and native push planning/dispatch have dedicated tests.

## Remaining release evidence

Reserve and enforce shared SES quota, including Auth mail outside the application outbox. Verify independent worker process deployment, database pool sizing, real provider throttling/outages and signed physical-device behavior. Define sustained workload and higher percentiles over longer runs; a single local burst does not establish monthly availability or production capacity. Inspect the current machine-readable report rather than treating historical timings as fixed guarantees.
