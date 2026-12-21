import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { z } from "zod";
import type { PushFeedbackSource } from "./push-feedback-source.ts";
export const feedbackDigest = (text: string) =>
  createHash("sha256").update(text).digest("hex");
const date = z.iso.datetime({ offset: true });
export const pushFeedbackRecord = z
  .object({
    kind: z.literal("pitchside.push-feedback.v1"),
    sourceScope: z.string().max(8192),
    logGroup: z.string().max(512),
    eventId: z.string().min(1).max(200),
    loggedAt: date,
    result: z.discriminatedUnion("type", [
      z
        .object({
          type: z.literal("invalid"),
          digest: z.string().regex(/^[a-f0-9]{64}$/),
        })
        .strict(),
      z
        .object({
          type: z.literal("delivery"),
          providerId: z.uuid(),
          endpoint: z.string().max(1024),
          tokenHash: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .nullable(),
          publishedAt: date,
          status: z.enum(["SUCCESS", "FAILURE"]),
          invalidToken: z.boolean(),
        })
        .strict(),
    ]),
  })
  .strict();
export type PushFeedbackRecord = z.infer<typeof pushFeedbackRecord>;
const event = z.object({
  id: z.string().min(1).max(200),
  timestamp: z.number().int().min(0).max(8640000000000000),
  message: z.string().max(262144),
});
function published(value: unknown) {
  const text = z.string().max(64).parse(value);
  // SNS documents its UTC log timestamp without an offset; also accept ISO8601.
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,3})?$/.test(
    text,
  )
    ? text.replace(" ", "T") + "Z"
    : text;
  return new Date(date.parse(normalized)).toISOString();
}
export function validFeedbackEndpoint(
  source: PushFeedbackSource,
  group: string,
  endpoint: string,
) {
  const application = source.logs.find((l) => l.name === group)?.application;
  const prefix = application?.replace(":app/", ":endpoint/") + "/";
  return (
    !!application &&
    endpoint.startsWith(prefix) &&
    z.uuid().safeParse(endpoint.slice(prefix.length)).success
  );
}
function delivery(
  source: PushFeedbackSource,
  group: string,
  message: string,
): PushFeedbackRecord["result"] {
  const raw = z
    .object({
      status: z.enum(["SUCCESS", "FAILURE"]),
      notification: z.object({ timestamp: z.string(), messageId: z.uuid() }),
      delivery: z.object({
        destination: z.string().max(1024),
        statusCode: z.number().int(),
        token: z.string().min(1).max(4096).optional(),
        providerResponse: z.string().max(32768).optional(),
      }),
    })
    .parse(JSON.parse(message));
  if (!validFeedbackEndpoint(source, group, raw.delivery.destination))
    throw Error("endpoint");
  const code = raw.delivery.statusCode;
  if (
    (raw.status === "SUCCESS" && (code < 200 || code >= 300)) ||
    (raw.status === "FAILURE" && code >= 200 && code < 300)
  )
    throw Error("outcome");
  let response: any;
  try {
    response = JSON.parse(raw.delivery.providerResponse || "null");
  } catch {
    response = null;
  }
  const app = source.logs.find((l) => l.name === group)!.application;
  const invalidToken =
    raw.status === "FAILURE" &&
    ((app.includes("/GCM/") &&
      code === 404 &&
      response?.error?.code === 404 &&
      Array.isArray(response?.error?.details) &&
      response.error.details.some(
        (d: any) =>
          d?.["@type"] ===
            "type.googleapis.com/google.firebase.fcm.v1.FcmError" &&
          d.errorCode === "UNREGISTERED",
      )) ||
      (app.includes("/APNS") &&
        code === 410 &&
        response?.reason === "Unregistered"));
  return {
    type: "delivery",
    providerId: raw.notification.messageId,
    endpoint: raw.delivery.destination,
    tokenHash: raw.delivery.token ? feedbackDigest(raw.delivery.token) : null,
    publishedAt: published(raw.notification.timestamp),
    status: raw.status,
    invalidToken,
  };
}
/** CloudWatch subscription -> bounded, redacted SQS records. Invocation IAM is
 * the source authentication boundary; fields alone are not proof of origin. */
export function normalizePushLogs(
  source: PushFeedbackSource,
  input: unknown,
): PushFeedbackRecord[] {
  try {
    const envelope = z
      .object({
        awslogs: z
          .object({
            data: z
              .string()
              .min(1)
              .max(2 * 1024 * 1024),
          })
          .strict(),
      })
      .strict()
      .parse(input);
    const payload = JSON.parse(
      gunzipSync(Buffer.from(envelope.awslogs.data, "base64"), {
        maxOutputLength: 4 * 1024 * 1024,
      }).toString("utf8"),
    );
    const batch = z
      .object({
        owner: z.string(),
        logGroup: z.string().max(512),
        logStream: z.string().max(512),
        messageType: z.enum(["DATA_MESSAGE", "CONTROL_MESSAGE"]),
        logEvents: z.array(event).max(10000),
      })
      .parse(payload);
    if (
      batch.owner !== source.push.accountId ||
      !source.logs.some((l) => l.name === batch.logGroup)
    )
      throw Error("source");
    if (batch.messageType === "CONTROL_MESSAGE") return [];
    return batch.logEvents.map((e) => {
      let result: PushFeedbackRecord["result"];
      try {
        result = delivery(source, batch.logGroup, e.message);
      } catch {
        result = { type: "invalid", digest: feedbackDigest(e.message) };
      }
      return {
        kind: "pitchside.push-feedback.v1",
        sourceScope: source.scope,
        logGroup: batch.logGroup,
        eventId: e.id,
        loggedAt: new Date(e.timestamp).toISOString(),
        result,
      };
    });
  } catch {
    throw Error("Invalid push log envelope");
  }
}
