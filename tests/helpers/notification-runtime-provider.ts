import { randomUUID, createHash } from "node:crypto";
import {
  outboxQueueSource,
  outboxQueuePolicy,
  type OutboxQueueConfiguration,
} from "../../apps/api/src/outbox-queue-source.ts";
import {
  emailQueueSource,
  type EmailQueueConfiguration,
} from "../../apps/api/src/email-queue-source.ts";
import {
  feedbackSource,
  feedbackPolicy,
  type FeedbackConfiguration,
} from "../../apps/api/src/ses-feedback-source.ts";
import type { NotificationRuntimeConfiguration } from "../../apps/api/src/notification-runtime.ts";
export type Stage = NotificationRuntimeConfiguration["kind"];
export function pipelineConfiguration(tag: string = randomUUID()) {
  const base = { region: "eu-west-1", accountId: "123456789012" };
  return {
    outbox: {
      ...base,
      queueName: `runtime-outbox-${tag}`,
      publisherRole: "outbox-relay",
      consumerRole: "outbox-consumer",
    } as OutboxQueueConfiguration,
    email: {
      ...base,
      queueName: `runtime-email-${tag}`,
      publisherRole: "email-relay",
      consumerRole: "email-consumer",
      configurationSet: "runtime-offline",
    } as EmailQueueConfiguration,
    feedback: {
      ...base,
      queueName: `runtime-feedback-${tag}`,
      topicName: `runtime-feedback-${tag}`,
      configurationSet: "runtime-offline",
    } as FeedbackConfiguration,
  };
}
export function pipelineProvider(
  config: ReturnType<typeof pipelineConfiguration>,
  options: {
    failSend?: boolean;
    failDelete?: boolean;
    failIdentity?: Stage;
    wrongRole?: Stage;
    beforeSend?: () => Promise<void>;
    beforeReceive?: (kind: Stage) => Promise<void>;
    beforeDelete?: (kind: Stage) => Promise<void>;
  } = {},
) {
  const outbox = outboxQueueSource(config.outbox),
    email = emailQueueSource(config.email),
    feedback = feedbackSource(config.feedback);
  const messages = new Map<string, any[]>([
    [outbox.queueUrl, []],
    [email.queueUrl, []],
    [feedback.queueUrl, []],
  ]);
  const calls: { kind: Stage; operation: string }[] = [],
    sends: any[] = [];
  const destroyed: Partial<Record<Stage, number>> = {};
  const json = (v: any) => ({
    response: {
      statusCode: 200,
      headers: { "content-type": "application/x-amz-json-1.0" },
      body: Buffer.from(JSON.stringify(v)),
    },
  });
  const xml = (v: string) => ({
    response: {
      statusCode: 200,
      headers: { "content-type": "text/xml" },
      body: Buffer.from(v),
    },
  });
  const esc = (s: string) =>
    s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  function enqueue(url: string, body: string) {
    const message = {
      MessageId: randomUUID(),
      ReceiptHandle: randomUUID(),
      Body: body,
      MD5OfBody: createHash("md5").update(body).digest("hex"),
    };
    messages.get(url)!.push(message);
    return message;
  }
  function feedbackFor(send: any) {
    const now = new Date().toISOString(),
      input = send.input;
    const event = {
      eventType: "Delivery",
      mail: {
        timestamp: now,
        messageId: send.id,
        source: "support@example.test",
        sourceArn: feedback.identityArn,
        sendingAccountId: feedback.accountId,
        destination: input.Destination.ToAddresses,
        tags: {
          ...Object.fromEntries(
            input.EmailTags.map((t: any) => [t.Name, [t.Value]]),
          ),
          "ses:configuration-set": [feedback.configurationSet],
        },
      },
      delivery: { timestamp: now, recipients: input.Destination.ToAddresses },
    };
    return enqueue(
      feedback.queueUrl,
      JSON.stringify({
        Type: "Notification",
        MessageId: randomUUID(),
        TopicArn: feedback.topicArn,
        Message: JSON.stringify(event),
      }),
    );
  }
  return {
    messages,
    calls,
    sends,
    destroyed,
    enqueue,
    feedbackFor,
    options,
    outbox,
    email,
    feedback,
    configuration(kind: Stage): NotificationRuntimeConfiguration {
      if (kind === "outbox-consumer")
        return { kind, queue: config.outbox, email: config.email };
      if (kind === "outbox-publisher") return { kind, queue: config.outbox };
      if (kind === "ses-feedback") return { kind, queue: config.feedback };
      return { kind, queue: config.email };
    },
    offline(kind: Stage) {
      const source = kind.startsWith("outbox-") ? outbox : email;
      return {
        credentials: {
          accessKeyId: "OFFLINE_PIPELINE",
          secretAccessKey: "synthetic-offline-only",
        },
        requestHandler: {
          destroy() {
            destroyed[kind] = (destroyed[kind] ?? 0) + 1;
          },
          async handle(req: any) {
            const text =
              typeof req.body === "string"
                ? req.body
                : new TextDecoder().decode(req.body);
            if (req.hostname.startsWith("sts.")) {
              calls.push({ kind, operation: "identity" });
              if (options.failIdentity === kind)
                throw Error("SYNTHETIC_PRIVATE_IDENTITY_FAILURE");
              const role =
                options.wrongRole === kind
                  ? "wrong-role"
                  : kind.endsWith("publisher")
                    ? source.publisherRole
                    : source.consumerRole;
              return xml(
                `<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><GetCallerIdentityResult><Account>${source.accountId}</Account><Arn>arn:aws:sts::${source.accountId}:assumed-role/${role}/offline</Arn><UserId>offline</UserId></GetCallerIdentityResult></GetCallerIdentityResponse>`,
              );
            }
            if (req.hostname.startsWith("sns.")) {
              calls.push({ kind, operation: "topic" });
              const attributes = {
                TopicArn: feedback.topicArn,
                Owner: feedback.accountId,
                Policy: JSON.stringify(
                  feedbackPolicy(
                    "sns:Publish",
                    feedback.topicArn,
                    "ses.amazonaws.com",
                    feedback.configurationArn,
                    feedback.accountId,
                  ),
                ),
              };
              return xml(
                `<GetTopicAttributesResponse xmlns="http://sns.amazonaws.com/doc/2010-03-31/"><GetTopicAttributesResult><Attributes>${Object.entries(
                  attributes,
                )
                  .map(
                    ([k, v]) =>
                      `<entry><key>${k}</key><value>${esc(v)}</value></entry>`,
                  )
                  .join(
                    "",
                  )}</Attributes></GetTopicAttributesResult></GetTopicAttributesResponse>`,
              );
            }
            if (req.hostname.startsWith("email.")) {
              calls.push({ kind, operation: "SES" });
              await options.beforeSend?.();
              const send = { id: randomUUID(), input: JSON.parse(text) };
              sends.push(send);
              return json({ MessageId: send.id });
            }
            const input = JSON.parse(text),
              op = req.headers["x-amz-target"]?.split(".").at(-1);
            calls.push({ kind, operation: op });
            const s = kind === "ses-feedback" ? feedback : source;
            if (input.QueueUrl !== s.queueUrl)
              throw Error("Unexpected offline queue");
            if (op === "GetQueueAttributes")
              return json({
                Attributes: {
                  QueueArn: s.queueArn,
                  SqsManagedSseEnabled: "true",
                  VisibilityTimeout: "120",
                  RedrivePolicy: JSON.stringify({
                    deadLetterTargetArn: s.deadLetterArn,
                    maxReceiveCount: 6,
                  }),
                  Policy: JSON.stringify(
                    kind === "ses-feedback"
                      ? feedbackPolicy(
                          "sqs:SendMessage",
                          feedback.queueArn,
                          "sns.amazonaws.com",
                          feedback.topicArn,
                          feedback.accountId,
                        )
                      : outboxQueuePolicy(source),
                  ),
                },
              });
            if (op === "SendMessage") {
              if (options.failSend)
                throw Error("SYNTHETIC_PRIVATE_SEND_FAILURE");
              const m = enqueue(s.queueUrl, input.MessageBody);
              return json({
                MessageId: m.MessageId,
                MD5OfMessageBody: m.MD5OfBody,
              });
            }
            if (op === "ReceiveMessage") {
              await options.beforeReceive?.(kind);
              return json({
                Messages: messages
                  .get(s.queueUrl)!
                  .slice(0, input.MaxNumberOfMessages),
              });
            }
            if (op === "DeleteMessage") {
              await options.beforeDelete?.(kind);
              if (options.failDelete)
                throw Error("SYNTHETIC_PRIVATE_DELETE_FAILURE");
              const queue = messages.get(s.queueUrl)!;
              const index = queue.findIndex(
                (m) => m.ReceiptHandle === input.ReceiptHandle,
              );
              if (index >= 0) queue.splice(index, 1);
              return json({});
            }
            if (op === "ChangeMessageVisibility") return json({});
            throw Error("Unexpected offline SDK operation");
          },
        },
      };
    },
  };
}
