import { SendMessageBatchCommand } from "@aws-sdk/client-sqs";
import type { OfflineQueueSDK } from "./work-sqs.ts";
import type { PushFeedbackConfiguration } from "./push-feedback-source.ts";
import { createPushFeedbackQueue } from "./push-feedback-queue.ts";
import { normalizePushLogs } from "./push-feedback-normalize.ts";
/** No database imports: this boundary can run in an isolated log-forwarding Lambda. */
export function createPushFeedbackForwarder(
  configuration: PushFeedbackConfiguration,
  offline?: OfflineQueueSDK,
) {
  const queue = createPushFeedbackQueue(configuration, offline),
    { source, sqs, verify } = queue;
  return {
    source,
    close: queue.close,
    async forward(input: unknown) {
      const records = normalizePushLogs(source, input);
      await verify("forwarder");
      for (let i = 0; i < records.length; i += 10) {
        const entries = records.slice(i, i + 10).map((r, n) => ({
          Id: `record-${n}`,
          MessageBody: JSON.stringify(r),
        }));
        const result = await sqs.send(
          new SendMessageBatchCommand({
            QueueUrl: source.queueUrl,
            Entries: entries,
          }),
          { abortSignal: AbortSignal.timeout(15000) },
        );
        const ids = new Set(result.Successful?.map((r) => r.Id));
        if (
          result.Failed?.length ||
          ids.size !== entries.length ||
          entries.some((e) => !ids.has(e.Id))
        )
          throw Error("Push feedback forward incomplete");
      }
      return { forwarded: records.length };
    },
  };
}
