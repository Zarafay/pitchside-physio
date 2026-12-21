import {
  runProviderProbe,
  runProviderOperation,
  InvalidProviderResponse,
  type ProviderProbe,
} from "./provider-probe-health.ts";
import {
  SQSClient,
  GetQueueAttributesCommand,
  SendMessageCommand,
  ReceiveMessageCommand,
  DeleteMessageCommand,
  ChangeMessageVisibilityCommand,
  type SQSClientConfig,
} from "@aws-sdk/client-sqs";
import { STSClient, GetCallerIdentityCommand } from "@aws-sdk/client-sts";
import {
  matchesOutboxQueuePolicy,
  type OutboxQueueSource,
} from "./outbox-queue-source.ts";
export type WorkQueueHooks<C> = {
  claim(id?: string): Promise<C | null>;
  start(claim: C): Promise<boolean>;
  body(claim: C): string;
  finish(claim: C, providerId: string | null): Promise<boolean>;
  consume(body: string): Promise<string>;
};
export type OfflineQueueSDK = {
  requestHandler: NonNullable<SQSClientConfig["requestHandler"]>;
  credentials: { accessKeyId: string; secretAccessKey: string };
};
export function createWorkSqs<C>(
  source: OutboxQueueSource,
  role: "publisher" | "consumer",
  hooks: WorkQueueHooks<C>,
  offline?: OfflineQueueSDK,
  service: NonNullable<ProviderProbe["service"]> = "work_queue",
) {
  if (process.env.APP_ENV === "local" && !offline)
    throw Error("Local SQS requires an intercepted SDK transport");
  const options = {
      region: source.region,
      maxAttempts: 1,
      ignoreConfiguredEndpointUrls: true,
      requestHandler: offline?.requestHandler ?? {
        connectionTimeout: 3000,
        requestTimeout: 25000,
      },
      ...(offline ? { credentials: offline.credentials } : {}),
    },
    sqs = new SQSClient(options),
    sts = new STSClient(options);
  const expectedRole =
    role === "publisher" ? source.publisherRole : source.consumerRole;
  const operation = <T>(
    name: NonNullable<ProviderProbe["operation"]>,
    run: () => Promise<T>,
  ) =>
    runProviderOperation(
      {
        family: "work-queue",
        service,
        scope: source.scope,
        role,
        operation: name,
      },
      run,
    );
  async function verify() {
    return runProviderProbe(
      { family: "work-queue", service, scope: source.scope, role },
      async () => {
        const opts = { abortSignal: AbortSignal.timeout(10000) },
          caller = await sts.send(new GetCallerIdentityCommand({}), opts);
        if (
          caller.Account !== source.accountId ||
          !caller.Arn?.startsWith(
            `arn:aws:sts::${source.accountId}:assumed-role/${expectedRole}/`,
          ) ||
          !caller.Arn.split("/")[2]
        )
          throw Error("Work queue role/account mismatch");
        const q = await sqs.send(
          new GetQueueAttributesCommand({
            QueueUrl: source.queueUrl,
            AttributeNames: [
              "QueueArn",
              "Policy",
              "SqsManagedSseEnabled",
              "RedrivePolicy",
              "VisibilityTimeout",
              "FifoQueue",
            ],
          }),
          opts,
        );
        let redrive: any;
        try {
          redrive = JSON.parse(q.Attributes?.RedrivePolicy || "null");
        } catch {
          throw Error("Work queue redrive mismatch");
        }
        if (
          q.Attributes?.QueueArn !== source.queueArn ||
          q.Attributes.SqsManagedSseEnabled !== "true" ||
          q.Attributes.FifoQueue === "true" ||
          Number(q.Attributes.VisibilityTimeout) !== 120 ||
          redrive?.deadLetterTargetArn !== source.deadLetterArn ||
          Number(redrive?.maxReceiveCount) !== 6 ||
          !matchesOutboxQueuePolicy(q.Attributes.Policy, source)
        )
          throw Error("Work queue policy/identity mismatch");
      },
    );
  }
  return {
    source,
    close() {
      sqs.destroy();
      sts.destroy();
    },
    async publishNext(eventId?: string) {
      if (role !== "publisher") throw Error("Publisher role required");
      await verify();
      const c = await hooks.claim(eventId);
      if (!c) return "idle";
      if (!(await hooks.start(c))) return "stale";
      let providerId: string | null = null;
      try {
        providerId = await operation("publish", async () => {
          const result = await sqs.send(
            new SendMessageCommand({
              QueueUrl: source.queueUrl,
              MessageBody: hooks.body(c),
            }),
            { abortSignal: AbortSignal.timeout(5000) },
          );
          if (
            !result.MessageId ||
            !/^[A-Za-z0-9_-]{1,200}$/.test(result.MessageId)
          )
            throw new InvalidProviderResponse();
          return result.MessageId;
        });
      } catch {
        /* Safe to republish this pointer: domain fanout remains idempotent. */
      }
      const recorded = await hooks.finish(c, providerId);
      return recorded ? (providerId ? "published" : "retry_or_held") : "stale";
    },
    async poll() {
      if (role !== "consumer") throw Error("Consumer role required");
      await verify();
      // One message avoids spending another message's visibility window waiting
      // behind earlier work. Concurrent workers coordinate through the DB row lock.
      const batch = await operation("receive", async () => {
        const response = await sqs.send(
          new ReceiveMessageCommand({
            QueueUrl: source.queueUrl,
            MaxNumberOfMessages: 1,
            WaitTimeSeconds: 20,
            VisibilityTimeout: 120,
          }),
          { abortSignal: AbortSignal.timeout(25000) },
        );
        if (
          response.Messages !== undefined &&
          !Array.isArray(response.Messages)
        )
          throw new InvalidProviderResponse();
        return response;
      });
      const result = {
        received: 0,
        acknowledged: 0,
        failed: 0,
        outcome: "empty",
      };
      for (const m of (batch.Messages ?? []).slice(0, 1)) {
        result.received++;
        if (!m.MessageId || !m.Body || !m.ReceiptHandle) {
          result.failed++;
          continue;
        }
        try {
          const outcome = await hooks.consume(m.Body);
          result.outcome = outcome;
          if (["applied", "duplicate", "stale", "held"].includes(outcome)) {
            await operation("acknowledge", async () => {
              await sqs.send(
                new DeleteMessageCommand({
                  QueueUrl: source.queueUrl,
                  ReceiptHandle: m.ReceiptHandle,
                }),
                { abortSignal: AbortSignal.timeout(5000) },
              );
            });
            result.acknowledged++;
          } else if (["busy", "deferred"].includes(outcome))
            await operation("defer", async () => {
              await sqs.send(
                new ChangeMessageVisibilityCommand({
                  QueueUrl: source.queueUrl,
                  ReceiptHandle: m.ReceiptHandle,
                  VisibilityTimeout: 60,
                }),
                { abortSignal: AbortSignal.timeout(5000) },
              );
            });
        } catch {
          result.failed++;
        } // Never log raw provider data or receipt handles.
      }
      return result;
    },
  };
}
