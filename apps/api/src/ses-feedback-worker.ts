import {
  runProviderProbe,
  runProviderOperation,
  InvalidProviderResponse,
} from "./provider-probe-health.ts";
import {
  SQSClient,
  GetQueueAttributesCommand,
  ReceiveMessageCommand,
  DeleteMessageCommand,
  type SQSClientConfig,
} from "@aws-sdk/client-sqs";
import { SNSClient, GetTopicAttributesCommand } from "@aws-sdk/client-sns";
import { STSClient, GetCallerIdentityCommand } from "@aws-sdk/client-sts";
import {
  feedbackSource,
  feedbackPolicy,
  matchesFeedbackPolicy,
  type FeedbackConfiguration,
} from "./ses-feedback-source.ts";
import { applySesFeedback } from "./ses-feedback.ts";

type Offline = {
  requestHandler: NonNullable<SQSClientConfig["requestHandler"]>;
  credentials: { accessKeyId: string; secretAccessKey: string };
};
export function createSesFeedbackWorker(
  configuration: FeedbackConfiguration,
  offline?: Offline,
) {
  if (process.env.APP_ENV === "local" && !offline)
    throw Error("Local feedback requires an intercepted SDK transport");
  const source = feedbackSource(configuration),
    options = {
      region: source.region,
      maxAttempts: 1,
      ignoreConfiguredEndpointUrls: true,
      requestHandler: offline?.requestHandler ?? {
        connectionTimeout: 3000,
        requestTimeout: 25000,
      },
      ...(offline ? { credentials: offline.credentials } : {}),
    };
  const sqs = new SQSClient(options),
    sns = new SNSClient(options),
    sts = new STSClient(options);
  return {
    source,
    close() {
      sqs.destroy();
      sns.destroy();
      sts.destroy();
    },
    async poll() {
      await runProviderProbe(
        { family: "ses-feedback", scope: source.scope, role: "consumer" },
        async () => {
          const opts = { abortSignal: AbortSignal.timeout(10000) };
          const caller = await sts.send(new GetCallerIdentityCommand({}), opts);
          if (
            caller.Account !== source.accountId ||
            !caller.Arn?.startsWith("arn:aws:") ||
            caller.Arn?.split(":")[4] !== source.accountId
          )
            throw Error("Feedback account mismatch");
          const q = await sqs.send(
            new GetQueueAttributesCommand({
              QueueUrl: source.queueUrl,
              AttributeNames: [
                "QueueArn",
                "Policy",
                "SqsManagedSseEnabled",
                "RedrivePolicy",
              ],
            }),
            opts,
          );
          const t = await sns.send(
            new GetTopicAttributesCommand({ TopicArn: source.topicArn }),
            opts,
          );
          let redrive: any;
          try {
            redrive = JSON.parse(q.Attributes?.RedrivePolicy || "null");
          } catch {
            throw Error("Feedback redrive policy mismatch");
          }
          if (
            redrive?.deadLetterTargetArn !== source.deadLetterArn ||
            Number(redrive?.maxReceiveCount) !== 6 ||
            q.Attributes?.QueueArn !== source.queueArn ||
            q.Attributes.SqsManagedSseEnabled !== "true" ||
            t.Attributes?.TopicArn !== source.topicArn ||
            t.Attributes.Owner !== source.accountId ||
            !matchesFeedbackPolicy(
              q.Attributes.Policy,
              feedbackPolicy(
                "sqs:SendMessage",
                source.queueArn,
                "sns.amazonaws.com",
                source.topicArn,
                source.accountId,
              ),
            ) ||
            !matchesFeedbackPolicy(
              t.Attributes.Policy,
              feedbackPolicy(
                "sns:Publish",
                source.topicArn,
                "ses.amazonaws.com",
                source.configurationArn,
                source.accountId,
              ),
            )
          )
            throw Error("Feedback source policy mismatch");
        },
      );
      const batch = await runProviderOperation(
        {
          family: "ses-feedback",
          scope: source.scope,
          role: "consumer",
          operation: "receive",
        },
        async () => {
          const response = await sqs.send(
            new ReceiveMessageCommand({
              QueueUrl: source.queueUrl,
              MaxNumberOfMessages: 10,
              WaitTimeSeconds: 20,
              VisibilityTimeout: 60,
            }),
            { abortSignal: AbortSignal.timeout(25000) },
          );
          if (
            response.Messages !== undefined &&
            !Array.isArray(response.Messages)
          )
            throw new InvalidProviderResponse();
          return response;
        },
      );
      const result = {
        applied: 0,
        duplicate: 0,
        held: 0,
        acknowledged: 0,
        failed: 0,
      };
      for (const m of (batch.Messages ?? []).slice(0, 10)) {
        if (!m.MessageId || !m.Body || !m.ReceiptHandle) {
          result.failed++;
          continue;
        }
        try {
          const outcome = await applySesFeedback(source, {
            id: m.MessageId,
            body: m.Body,
          });
          result[outcome]++;
          // Poison/conflicting messages stay unacknowledged for the queue's redrive
          // policy. Only committed valid receipts (including duplicates) are deleted.
          if (outcome !== "held") {
            await runProviderOperation(
              {
                family: "ses-feedback",
                scope: source.scope,
                role: "consumer",
                operation: "acknowledge",
              },
              async () => {
                await sqs.send(
                  new DeleteMessageCommand({
                    QueueUrl: source.queueUrl,
                    ReceiptHandle: m.ReceiptHandle,
                  }),
                  { abortSignal: AbortSignal.timeout(5000) },
                );
              },
            );
            result.acknowledged++;
          }
        } catch {
          result.failed++;
        } // No raw provider payloads/diagnostics in logs.
      }
      return result;
    },
  };
}
