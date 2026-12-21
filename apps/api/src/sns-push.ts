import {
  SNSClient,
  CreatePlatformEndpointCommand,
  GetEndpointAttributesCommand,
  PublishCommand,
  type SNSClientConfig,
} from "@aws-sdk/client-sns";
import { STSClient, GetCallerIdentityCommand } from "@aws-sdk/client-sts";
import { z } from "zod";
import {
  PushTransportError,
  type PushAttempt,
  type PushTarget,
  type PushTransport,
} from "./push-transport.ts";
const schema = z
  .object({
    region: z.string().regex(/^[a-z]{2}-[a-z]+-\d$/),
    accountId: z.string().regex(/^\d{12}$/),
    androidApplication: z.string(),
    iosApplication: z.string(),
    iosSandbox: z.boolean(),
  })
  .strict();
export type SnsPushConfiguration = z.infer<typeof schema>;
type Offline = {
  requestHandler: NonNullable<SNSClientConfig["requestHandler"]>;
  credentials: { accessKeyId: string; secretAccessKey: string };
};
const title = "Pitchside Physio",
  body = "You have an update. Open Pitchside to view it securely.";
function failure(e: any, sending: boolean): PushTransportError {
  if (e instanceof PushTransportError) return e;
  const status = e?.$metadata?.httpStatusCode,
    name = e?.name;
  if (status === 400 && name === "EndpointDisabledException")
    return new PushTransportError("invalid_token");
  if (
    [400, 429].includes(status) &&
    ["ThrottledException", "Throttling", "ThrottlingException"].includes(name)
  )
    return new PushTransportError("retryable");
  if (
    [400, 403, 404].includes(status) &&
    [
      "InvalidParameterException",
      "InvalidParameterValueException",
      "AuthorizationErrorException",
      "NotFoundException",
      "PlatformApplicationDisabledException",
      "InvalidSecurityException",
    ].includes(name)
  )
    return new PushTransportError("permanent");
  return new PushTransportError(sending ? "ambiguous" : "retryable");
}
export function snsPushSource(configuration: SnsPushConfiguration) {
  const parsed = schema.safeParse(configuration);
  if (!parsed.success) throw new PushTransportError("permanent");
  const c = Object.freeze(parsed.data),
    prefix = `arn:aws:sns:${c.region}:${c.accountId}:`,
    ios = c.iosSandbox ? "APNS_SANDBOX" : "APNS";
  if (
    !new RegExp(`^${prefix}app/GCM/[A-Za-z0-9_-]{1,256}$`).test(
      c.androidApplication,
    ) ||
    !new RegExp(`^${prefix}app/${ios}/[A-Za-z0-9_-]{1,256}$`).test(
      c.iosApplication,
    )
  )
    throw new PushTransportError("permanent");
  return Object.freeze({
    ...c,
    ios,
    scope: JSON.stringify([
      c.region,
      c.accountId,
      c.androidApplication,
      c.iosApplication,
      "ie.pitchsidephysio.app",
    ]),
  });
}
export function createSnsPushTransport(
  configuration: SnsPushConfiguration,
  offline?: Offline,
): PushTransport & { close(): void } {
  if (process.env.APP_ENV === "local" && !offline)
    throw new PushTransportError("permanent");
  const c = snsPushSource(configuration),
    ios = c.ios;
  const options = {
    region: c.region,
    maxAttempts: 1,
    ignoreConfiguredEndpointUrls: true,
    requestHandler: offline?.requestHandler ?? {
      connectionTimeout: 3000,
      requestTimeout: 15000,
    },
    ...(offline ? { credentials: offline.credentials } : {}),
  };
  const sns = new SNSClient(options),
    sts = new STSClient(options),
    ready = new WeakMap<
      PushAttempt,
      { endpoint: string; platform: PushTarget["platform"] }
    >();
  return {
    kind: "sns",
    scope: c.scope,
    async prepare(target, attempt) {
      ready.delete(attempt);
      if (
        !z
          .object({ jobId: z.uuid(), claimToken: z.uuid() })
          .strict()
          .safeParse(attempt).success ||
        !z
          .object({
            platform: z.enum(["ios", "android"]),
            token: z.string().min(20).max(4096),
          })
          .strict()
          .safeParse(target).success
      )
        throw new PushTransportError("permanent");
      try {
        const id = await sts.send(new GetCallerIdentityCommand({}), {
          abortSignal: AbortSignal.timeout(5000),
        });
        if (
          id.Account !== c.accountId ||
          !id.Arn?.startsWith("arn:aws:") ||
          id.Arn.split(":")[4] !== c.accountId
        )
          throw new PushTransportError("permanent");
        const app =
          target.platform === "ios" ? c.iosApplication : c.androidApplication;
        const created = await sns.send(
          new CreatePlatformEndpointCommand({
            PlatformApplicationArn: app,
            Token: target.token,
          }),
          { abortSignal: AbortSignal.timeout(15000) },
        );
        const endpoint = created.EndpointArn,
          expected = app.replace(":app/", ":endpoint/") + "/";
        if (
          !endpoint?.startsWith(expected) ||
          !z.uuid().safeParse(endpoint.slice(expected.length)).success
        )
          throw new PushTransportError("permanent");
        const attributes = await sns.send(
          new GetEndpointAttributesCommand({ EndpointArn: endpoint }),
          { abortSignal: AbortSignal.timeout(5000) },
        );
        // Never blindly re-enable an endpoint or replace its token on provider error.
        if (attributes.Attributes?.Token !== target.token)
          throw new PushTransportError("permanent");
        if (attributes.Attributes.Enabled !== "true")
          throw new PushTransportError("invalid_token");
        ready.set(attempt, { endpoint, platform: target.platform });
        return { endpoint };
      } catch (e) {
        throw failure(e, false);
      }
    },
    async send(notice, attempt) {
      const prepared = ready.get(attempt);
      ready.delete(attempt);
      if (
        !prepared ||
        !z
          .object({
            notificationId: z.uuid(),
            recipientId: z.uuid(),
            expiresAt: z.number().int().nonnegative().max(8640000000000000),
          })
          .strict()
          .safeParse(notice).success
      )
        throw new PushTransportError("permanent");
      const ttl = Math.min(
        300,
        Math.floor((notice.expiresAt - Date.now()) / 1000),
      );
      if (ttl < 1) throw new PushTransportError("expired");
      const data = {
        kind: "pitchside.notification.v1",
        notificationId: notice.notificationId,
        recipientId: notice.recipientId,
      };
      const payload =
        prepared.platform === "android"
          ? {
              GCM: JSON.stringify({
                fcmV1Message: {
                  message: {
                    notification: { title, body },
                    data,
                    android: {
                      ttl: `${ttl}s`,
                      notification: {
                        channel_id: "pitchside-updates",
                        tag: notice.notificationId,
                      },
                    },
                  },
                },
              }),
            }
          : {
              [ios]: JSON.stringify({
                aps: { alert: { title, body } },
                ...data,
              }),
            };
      try {
        const result = await sns.send(
          new PublishCommand({
            TargetArn: prepared.endpoint,
            MessageStructure: "json",
            Message: JSON.stringify({ default: body, ...payload }),
            MessageAttributes:
              prepared.platform === "ios"
                ? {
                    "AWS.SNS.MOBILE.APNS.PUSH_TYPE": {
                      DataType: "String",
                      StringValue: "alert",
                    },
                    "AWS.SNS.MOBILE.APNS.TOPIC": {
                      DataType: "String",
                      StringValue: "ie.pitchsidephysio.app",
                    },
                    [`AWS.SNS.MOBILE.${ios}.TTL`]: {
                      DataType: "String",
                      StringValue: String(ttl),
                    },
                  }
                : {
                    "AWS.SNS.MOBILE.FCM.TTL": {
                      DataType: "String",
                      StringValue: String(ttl),
                    },
                  },
          }),
          { abortSignal: AbortSignal.timeout(15000) },
        );
        if (!result.MessageId || result.MessageId.length > 256)
          throw new PushTransportError("ambiguous");
        return { messageId: result.MessageId };
      } catch (e) {
        throw failure(e, true);
      }
    },
    close() {
      sns.destroy();
      sts.destroy();
    },
  };
}
