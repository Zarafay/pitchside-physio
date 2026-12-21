import { gzipSync } from "node:zlib";
import { randomUUID } from "node:crypto";
import {
  pushFeedbackSource,
  type PushFeedbackConfiguration,
} from "../../apps/api/src/push-feedback-source.ts";
export const pushFeedbackConfiguration: PushFeedbackConfiguration = {
  push: {
    region: "eu-west-1",
    accountId: "123456789012",
    androidApplication:
      "arn:aws:sns:eu-west-1:123456789012:app/GCM/offline-feedback",
    iosApplication:
      "arn:aws:sns:eu-west-1:123456789012:app/APNS_SANDBOX/offline-feedback",
    iosSandbox: true,
  },
  queueName: "offline-feedback",
  forwarderRoleName: "offline-forwarder",
  consumerRoleName: "offline-consumer",
  logs: [
    {
      name: "/offline/push/android",
      application:
        "arn:aws:sns:eu-west-1:123456789012:app/GCM/offline-feedback",
    },
    {
      name: "/offline/push/ios",
      application:
        "arn:aws:sns:eu-west-1:123456789012:app/APNS_SANDBOX/offline-feedback",
    },
  ],
};
export const pushFeedbackTestSource = pushFeedbackSource(
  pushFeedbackConfiguration,
);
export function cloudwatchBatch(
  messages: unknown[],
  change: Record<string, unknown> = {},
) {
  return {
    awslogs: {
      data: gzipSync(
        JSON.stringify({
          owner: "123456789012",
          logGroup: "/offline/push/android",
          logStream: "synthetic-stream",
          messageType: "DATA_MESSAGE",
          logEvents: messages.map((m) => ({
            id: randomUUID(),
            timestamp: Date.now(),
            message: JSON.stringify(m),
          })),
          ...change,
        }),
      ).toString("base64"),
    },
  };
}
export function providerLog(
  options: {
    id?: string;
    endpoint?: string;
    token?: string;
    status?: string;
    invalid?: boolean;
  } = {},
) {
  return {
    status: options.status ?? "SUCCESS",
    notification: {
      timestamp: new Date().toISOString(),
      messageId: options.id ?? randomUUID(),
    },
    delivery: {
      destination:
        options.endpoint ??
        "arn:aws:sns:eu-west-1:123456789012:endpoint/GCM/offline-feedback/" +
          randomUUID(),
      token: options.token ?? "synthetic-secret-token".repeat(4),
      statusCode:
        options.status === "FAILURE" ? (options.invalid ? 404 : 503) : 200,
      providerResponse: options.invalid
        ? JSON.stringify({
            error: {
              code: 404,
              details: [
                {
                  "@type":
                    "type.googleapis.com/google.firebase.fcm.v1.FcmError",
                  errorCode: "UNREGISTERED",
                },
              ],
            },
          })
        : "Private diagnostic text must not be stored",
    },
  };
}
