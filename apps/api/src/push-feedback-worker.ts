import {
  ReceiveMessageCommand,
  DeleteMessageCommand,
} from "@aws-sdk/client-sqs";
import type { OfflineQueueSDK } from "./work-sqs.ts";
import type { PushFeedbackConfiguration } from "./push-feedback-source.ts";
import { createPushFeedbackQueue } from "./push-feedback-queue.ts";
import { applyPushFeedback } from "./push-feedback.ts";
export function createPushFeedbackWorker(
  configuration: PushFeedbackConfiguration,
  offline?: OfflineQueueSDK,
) {
  const queue = createPushFeedbackQueue(configuration, offline),
    { source, sqs, verify } = queue;
  return {
    source,
    close: queue.close,
    async poll() {
      await verify("consumer");
      const batch = await sqs.send(
        new ReceiveMessageCommand({
          QueueUrl: source.queueUrl,
          MaxNumberOfMessages: 10,
          WaitTimeSeconds: 20,
          VisibilityTimeout: 60,
        }),
        { abortSignal: AbortSignal.timeout(25000) },
      );
      const counts = {
        applied: 0,
        duplicate: 0,
        held: 0,
        acknowledged: 0,
        failed: 0,
      };
      for (const m of (batch.Messages ?? []).slice(0, 10)) {
        if (!m.MessageId || !m.Body || !m.ReceiptHandle) {
          counts.failed++;
          continue;
        }
        try {
          const result = await applyPushFeedback(source, {
            id: m.MessageId,
            body: m.Body,
          });
          counts[result]++;
          if (result !== "held") {
            await sqs.send(
              new DeleteMessageCommand({
                QueueUrl: source.queueUrl,
                ReceiptHandle: m.ReceiptHandle,
              }),
              { abortSignal: AbortSignal.timeout(5000) },
            );
            counts.acknowledged++;
          }
        } catch {
          counts.failed++;
        } // Never log raw provider diagnostics or tokens.
      }
      return counts;
    },
  };
}
