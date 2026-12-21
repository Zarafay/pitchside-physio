import { createOutboxSqs } from "./outbox-sqs.ts";
import { createEmailSqs } from "./email-sqs.ts";
import { createSesFeedbackWorker } from "./ses-feedback-worker.ts";
import { recoverExpiredEmailClaims } from "./events.ts";
import {
  createWorkerSupervisor,
  type WorkerTask,
} from "./worker-supervisor.ts";
import type { OutboxQueueConfiguration } from "./outbox-queue-source.ts";
import type { EmailQueueConfiguration } from "./email-queue-source.ts";
import type { FeedbackConfiguration } from "./ses-feedback-source.ts";
import type { OfflineQueueSDK } from "./work-sqs.ts";

export type NotificationRuntimeConfiguration =
  | { kind: "outbox-publisher"; queue: OutboxQueueConfiguration }
  | {
      kind: "outbox-consumer";
      queue: OutboxQueueConfiguration;
      email: EmailQueueConfiguration;
    }
  | {
      kind: "email-publisher" | "email-consumer";
      queue: EmailQueueConfiguration;
    }
  | { kind: "ses-feedback"; queue: FeedbackConfiguration };

/** One stage per process identity. Publisher/consumer IAM roles must not be
 * combined. Local construction always requires intercepted provider HTTP. */
export function createNotificationRuntime(
  configuration: NotificationRuntimeConfiguration,
  offline?: OfflineQueueSDK,
  options: { intervalMs?: number; onFailure?: (name: string) => void } = {},
) {
  // Consumers long-poll the provider; publishers need enough local cadence to
  // keep the essential lane moving during a burst. Provider/account quotas and
  // deployed capacity still require their own validation.
  const intervalMs = options.intervalMs ?? 25;
  if (!Number.isInteger(intervalMs) || intervalMs < 10 || intervalMs > 60000)
    throw Error("Invalid notification worker interval");
  const counters = {
    published: 0,
    idle: 0,
    stale: 0,
    retry_or_held: 0,
    received: 0,
    acknowledged: 0,
    applied: 0,
    duplicate: 0,
    held: 0,
    busy: 0,
    deferred: 0,
    invalid: 0,
    failed: 0,
    recovered: 0,
  };
  type Counter = keyof typeof counters;
  const increment = (key: Counter, amount = 1) => {
    counters[key] = Math.min(Number.MAX_SAFE_INTEGER, counters[key] + amount);
  };
  const tasks: WorkerTask[] = [];
  let close: () => void;
  if (
    configuration.kind === "outbox-publisher" ||
    configuration.kind === "email-publisher"
  ) {
    const client =
      configuration.kind === "outbox-publisher"
        ? createOutboxSqs(configuration.queue, "publisher", offline)
        : createEmailSqs(configuration.queue, "publisher", offline);
    close = client.close;
    tasks.push({
      name: configuration.kind,
      intervalMs,
      run: async () => {
        const result = await client.publishNext();
        increment(result);
        if (result === "retry_or_held")
          throw Error("Notification publication requires attention");
      },
    });
  } else if (
    configuration.kind === "outbox-consumer" ||
    configuration.kind === "email-consumer"
  ) {
    if (configuration.kind === "outbox-consumer" && !configuration.email)
      throw Error("Downstream email queue is required");
    const client =
      configuration.kind === "outbox-consumer"
        ? createOutboxSqs(
            configuration.queue,
            "consumer",
            offline,
            configuration.email,
          )
        : createEmailSqs(configuration.queue, "consumer", offline);
    close = client.close;
    if (configuration.kind === "email-consumer")
      tasks.push({
        name: "email-recovery",
        intervalMs,
        run: async () => {
          increment(
            "recovered",
            await recoverExpiredEmailClaims(client.source.scope),
          );
        },
      });
    tasks.push({
      name: configuration.kind,
      intervalMs,
      run: async () => {
        const result = await client.poll();
        increment("received", result.received);
        increment("acknowledged", result.acknowledged);
        increment("failed", result.failed);
        if (
          [
            "applied",
            "duplicate",
            "stale",
            "held",
            "busy",
            "deferred",
            "invalid",
          ].includes(result.outcome)
        )
          increment(result.outcome as Counter);
        if (result.failed || result.outcome === "invalid")
          throw Error("Notification consumption requires attention");
      },
    });
  } else if (configuration.kind === "ses-feedback") {
    const client = createSesFeedbackWorker(configuration.queue, offline);
    close = client.close;
    tasks.push({
      name: configuration.kind,
      intervalMs,
      run: async () => {
        const result = await client.poll();
        for (const key of [
          "applied",
          "duplicate",
          "held",
          "acknowledged",
          "failed",
        ] as const)
          increment(key, result[key]);
        if (result.failed)
          throw Error("Notification feedback requires attention");
      },
    });
  } else throw Error("Invalid notification worker stage");
  const supervisor = createWorkerSupervisor(tasks, options.onFailure);
  let stopping: Promise<void> | undefined;
  return {
    start: supervisor.start,
    runOnce: supervisor.runOnce,
    snapshot: () => ({ ...supervisor.snapshot(), counters: { ...counters } }),
    stop() {
      return (stopping ??= supervisor.stop().then(close));
    },
  };
}
