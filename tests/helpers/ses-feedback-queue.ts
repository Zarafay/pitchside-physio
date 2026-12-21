import { expect } from "vitest";
import { createHash } from "node:crypto";
import {
  feedbackPolicy,
  type FeedbackSource,
} from "../../apps/api/src/ses-feedback-source.ts";
import { createSesFeedbackWorker } from "../../apps/api/src/ses-feedback-worker.ts";
export function offlineFeedbackQueue(
  source: FeedbackSource,
  messages: any[],
  change: any = {},
) {
  const calls: string[] = [],
    acks: string[] = [],
    queuePolicy = feedbackPolicy(
      "sqs:SendMessage",
      source.queueArn,
      "sns.amazonaws.com",
      source.topicArn,
      source.accountId,
    ),
    topicPolicy = feedbackPolicy(
      "sns:Publish",
      source.topicArn,
      "ses.amazonaws.com",
      source.configurationArn,
      source.accountId,
    );
  const xml = (text: string) => ({
      response: {
        statusCode: 200,
        headers: { "content-type": "text/xml" },
        body: Buffer.from(text),
      },
    }),
    json = (value: any) => ({
      response: {
        statusCode: 200,
        headers: { "content-type": "application/x-amz-json-1.0" },
        body: Buffer.from(JSON.stringify(value)),
      },
    }),
    esc = (s: string) =>
      s
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;");
  const handler = {
    handle: async (req: any) => {
      const body =
        typeof req.body === "string"
          ? req.body
          : new TextDecoder().decode(req.body);
      if (req.hostname.startsWith("sts.")) {
        calls.push("identity");
        return xml(
          `<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><GetCallerIdentityResult><Account>${change.account ?? source.accountId}</Account><Arn>arn:aws:iam::${source.accountId}:role/offline</Arn><UserId>offline</UserId></GetCallerIdentityResult></GetCallerIdentityResponse>`,
        );
      }
      if (req.hostname.startsWith("sns.")) {
        calls.push("topic");
        const attrs = {
          TopicArn: source.topicArn,
          Owner: source.accountId,
          Policy: JSON.stringify(topicPolicy),
          ...(change.topic ?? {}),
        };
        return xml(
          `<GetTopicAttributesResponse xmlns="http://sns.amazonaws.com/doc/2010-03-31/"><GetTopicAttributesResult><Attributes>${Object.entries(
            attrs,
          )
            .map(
              ([k, v]) =>
                `<entry><key>${k}</key><value>${esc(String(v))}</value></entry>`,
            )
            .join(
              "",
            )}</Attributes></GetTopicAttributesResult></GetTopicAttributesResponse>`,
        );
      }
      const operation = req.headers["x-amz-target"]?.split(".").at(-1);
      calls.push(operation);
      if (change.failProviderOperation === operation)
        throw Object.assign(
          new Error("PRIVATE feedback provider unavailable"),
          { code: "ECONNRESET" },
        );
      const input = JSON.parse(body);
      expect(input.QueueUrl).toBe(source.queueUrl);
      if (operation === "GetQueueAttributes")
        return json({
          Attributes: {
            QueueArn: source.queueArn,
            SqsManagedSseEnabled: "true",
            Policy: JSON.stringify(queuePolicy),
            RedrivePolicy: JSON.stringify({
              deadLetterTargetArn: source.deadLetterArn,
              maxReceiveCount: 6,
            }),
            ...(change.queue ?? {}),
          },
        });
      if (operation === "ReceiveMessage") {
        expect(input.MaxNumberOfMessages).toBe(10);
        return json({
          Messages: messages.map((m) => ({
            MessageId: m.id,
            Body: m.body,
            MD5OfBody: createHash("md5").update(m.body).digest("hex"),
            ReceiptHandle: `handle-${m.id}`,
          })),
        });
      }
      if (operation === "DeleteMessage") {
        await change.beforeDelete?.();
        if (change.failDelete) throw Error("Synthetic delete outage");
        acks.push(input.ReceiptHandle);
        return json({});
      }
      throw Error("Unexpected SDK operation");
    },
  };
  const worker = createSesFeedbackWorker(
    {
      region: source.region,
      accountId: source.accountId,
      configurationSet: source.configurationSet,
      topicName: source.topicName,
      queueName: source.queueName,
    },
    {
      requestHandler: handler,
      credentials: {
        accessKeyId: "OFFLINE_TEST_KEY",
        secretAccessKey: "synthetic-secret",
      },
    },
  );
  return { worker, calls, acks, change };
}
