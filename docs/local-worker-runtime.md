# Local worker supervision and shutdown

Local background work now shares one supervisor between the API and a standalone worker process. This fixes two runtime problems: a scheduler failure previously prevented the same combined cycle from reaching notifications, and shutdown could close PostgreSQL while a worker was still using it. No cloud provider or hosted runtime is activated by this change.

## Running locally

By default, the API starts fourteen independent task loops: rate-limit maintenance, closure-address maintenance, email-identity maintenance, account closure, scheduling, payment cancellation, refunds, provider recovery, provider-event processing, document scanning, case-file scanning, case-file cleanup, notification processing and operational monitoring. Each loop waits its configured interval after the previous cycle finishes. A slow cycle never overlaps itself in the same process. Another task's exception cannot prevent healthy loops from running. Existing database claims, leases, business guards and idempotency remain responsible for coordination between processes.

`npm run worker` keeps its one-shot maintenance behavior. It runs tasks in order, continues after a rejected task and exits nonzero if any task fails. `npm run worker:watch` starts continuous local work with the same composition and no HTTP listener. It uses the restricted `pitchside_api` database credentials and rejects administrative context, including import wrappers.

For a deliberately separated local API and worker, set `LOCAL_WORKER_MODE=external` for the API and run `npm run worker:watch` in a separate terminal. The default is `embedded`; unrecognised values fail startup. External mode does not launch a worker automatically. API health explicitly reports `external-unobserved`, so a healthy API response is not evidence that an external worker is running. A deployment-level heartbeat/readiness contract and distributed worker monitoring remain release work. Keep the checked-in local environment on its default unless intentionally testing separation.

## Failure and shutdown behavior

Cycle failures record only a fixed message and the validated task name. Raw exception objects, provider response text, recipient data and credentials are not passed to the supervisor's reporter. The health response exposes bounded task counters, current running state and last start/finish/success timestamps. A completed cycle means its function returned; it does not prove that every queued item was delivered, and it is never a provider-delivery receipt. Failed item records remain in their existing administrator queues.

On SIGINT or SIGTERM, the runtime stops scheduling new cycles, closes HTTP ingress, and waits for current workers and HTTP requests. Only then does it close the shared PostgreSQL pool. Repeated shutdown signals share the same drain operation. A successful drain exits zero. A failure or the fixed 30-second deadline exits nonzero; it does not claim that an external send was cancelled. Existing pre-send versus post-send lease recovery determines what can retry after restart. SIGKILL and machine failure cannot drain, so durable leases still matter.

A deadline also bounds resource cleanup. When active work has not drained, the shutdown helper does not close the pool underneath it. The process is terminated nonzero after the deadline; unknown provider acceptance must remain ambiguous under the existing delivery contracts. The runtime does not reset claims or automatically replay held deliveries during shutdown.

## Verification

Focused tests exercise non-overlap, independent progress, rejection and reporter failure, recovery counters, immutable snapshots, one-shot order, duplicate start, concurrent manual invocations, repeat shutdown calls, ingress/work draining, blocked cleanup and deadline behavior. Real child-process tests send SIGTERM to a controlled active delivery and to a deliberately stuck task.

An additional test launches the actual worker daemon with the restricted runtime database login while PostgreSQL holds an exclusive lock on the outbox. It observes the new runtime connection waiting on that lock, requests SIGTERM, verifies that the process remains alive while work is blocked, releases the lock and observes exit zero. The fixture transaction is rolled back and the child process is removed. Existing tests continue to verify administrator-context rejection and API/Data API role boundaries.

See `output/implementation/worker-runtime-verification.json` for exact current test totals and evidence. No schema migration, new provider send, public URL or cloud deployment is part of this checkpoint. SES/SNS/SQS workers, endpoint lifecycle recovery and real provider validation are still separate activation work.

## Persistent task health (migration 83)

The API's embedded workers and `worker:watch` now record shared task progress in `private.worker_health`. The migration seeds all fourteen expected local targets, so a task that never starts can also become overdue. One-shot `npm run worker` deliberately does not assert continuous-worker health. These rows describe task progress across processes, not whether every replica is alive.

A target becomes unhealthy after three consecutive failed observed cycles or when its last successful-cycle deadline passes. The provisional deadline is the task cadence plus 120 seconds; the policy is saved on each target and is not silently replaced at restart. Starts and heartbeats never extend that deadline. Newer completed revisions fence delayed results. Only a newer recorded success can recover an incident, and that success does not prove individual messages were delivered or bookings completed.

`ops.worker_unhealthy` uses the existing incident lifecycle, administrator audience, email/inbox guards, acknowledgement deadline and one reminder per cycle. Diagnostics contain only fixed task, failure-category and scheduler-stage values. Raw error text is never included. Repeated observations retain one incident; recovery and subsequent reopening remain separate transitions. Web and app administrator views use the same safe labels.

Run `npm run worker:monitor:watch` in a **separate local process** to detect stalled or stopped background workers. `npm run worker:monitor` performs one check. Its independent loops check task health every five seconds, issue due incident reminders and run the durable local notification dispatcher as a fallback. They never renew background-task deadlines. Email remains in local Mailpit; no remote provider is enabled. Like the main worker, it requires the restricted runtime login and drains on SIGINT/SIGTERM.

Observer failures must not change a task's result, retry its work or expose its error. Health transactions use a 500 ms lock timeout and 1,500 ms statement timeout; connection acquisition is bounded by the existing five-second pool timeout. A failed observation emits only a fixed diagnostic. Health writes and incident emission commit atomically. Database/browser roles cannot read private task-health rows; runtime observations cannot rewrite target identity or policy snapshots.

This separate process still depends on the same host, PostgreSQL and local mail service. A failed monitor, database or host requires an independently operated external monitor and escalation channel before launch. Cloud notification/push runtimes are separate and are not covered by this local task registry. Timings require operational approval. Verification and limits are recorded in `output/implementation/worker-health-verification.json`.

Node documents the effect of [process termination and signal handlers](https://nodejs.org/api/process.html); Nest documents that [application close runs shutdown hooks but does not itself terminate the process](https://docs.nestjs.com/fundamentals/lifecycle-events). The application explicitly drains its own loops in addition to closing Nest.


Migration 147 adds the independent `notifications-discovery` task, making 18 expected local health targets. The current N41 local acceptance environment intentionally separates API and worker pools. `npm run dev:isolated` starts the watched API/worker/web processes together; API health remains `external-unobserved`, and the monitor checks durable per-task success. Generic fixture `runWorker()` retains its all-class behavior; the daemon explicitly selects essential or discovery work. See [notification capacity](notification-lanes.md).
