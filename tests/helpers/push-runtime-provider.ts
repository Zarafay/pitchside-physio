import { randomUUID } from "node:crypto";
import type { SnsPushConfiguration } from "../../apps/api/src/sns-push.ts";
export const pushRuntimeConfig: SnsPushConfiguration = {
  region: "eu-west-1",
  accountId: "123456789012",
  androidApplication:
    "arn:aws:sns:eu-west-1:123456789012:app/GCM/pitchside-runtime-offline",
  iosApplication:
    "arn:aws:sns:eu-west-1:123456789012:app/APNS_SANDBOX/pitchside-runtime-offline",
  iosSandbox: true,
};
/** Actual pinned SDK serialization; every HTTP request terminates in memory. */
export function pushRuntimeProvider(
  options: { publish?: () => Promise<void>; network?: boolean } = {},
) {
  const calls: string[] = [],
    tokens = new Map<string, string>();
  const publications: { target: string; notificationId: string }[] = [];
  let destroyed = 0;
  return {
    calls,
    publications,
    get destroyed() {
      return destroyed;
    },
    offline: {
      credentials: {
        accessKeyId: "OFFLINE_RUNTIME",
        secretAccessKey: "synthetic-offline-only",
      },
      requestHandler: {
        destroy() {
          destroyed++;
        },
        async handle(req: any) {
          const body = new URLSearchParams(Buffer.from(req.body).toString()),
            action = body.get("Action")!;
          calls.push(action);
          let content = "";
          if (action === "GetCallerIdentity")
            content = `<Arn>arn:aws:iam::123456789012:role/offline</Arn><UserId>offline</UserId><Account>123456789012</Account>`;
          else if (action === "CreatePlatformEndpoint") {
            const endpoint =
              body
                .get("PlatformApplicationArn")!
                .replace(":app/", ":endpoint/") +
              "/" +
              randomUUID();
            tokens.set(endpoint, body.get("Token")!);
            content = `<EndpointArn>${endpoint}</EndpointArn>`;
          } else if (action === "GetEndpointAttributes")
            content = `<Attributes><entry><key>Enabled</key><value>true</value></entry><entry><key>Token</key><value>${tokens.get(body.get("EndpointArn")!)}</value></entry></Attributes>`;
          else if (action === "Publish") {
            const payload = JSON.parse(body.get("Message")!);
            const platform = JSON.parse(
              payload.GCM || payload.APNS_SANDBOX || payload.APNS,
            );
            publications.push({
              target: body.get("TargetArn")!,
              notificationId:
                platform.fcmV1Message?.message.data.notificationId ||
                platform.notificationId,
            });
            await options.publish?.();
            if (options.network)
              throw Error("SYNTHETIC_PRIVATE_UPSTREAM_DIAGNOSTIC");
            content = `<MessageId>${randomUUID()}</MessageId>`;
          } else throw Error("Unexpected offline SDK action");
          return {
            response: {
              statusCode: 200,
              headers: { "content-type": "text/xml" },
              body: Buffer.from(
                `<${action}Response xmlns="${action === "GetCallerIdentity" ? "https://sts.amazonaws.com/doc/2011-06-15/" : "https://sns.amazonaws.com/doc/2010-03-31/"}"><${action}Result>${content}</${action}Result><ResponseMetadata><RequestId>offline</RequestId></ResponseMetadata></${action}Response>`,
              ),
            },
          };
        },
      },
    },
  };
}
