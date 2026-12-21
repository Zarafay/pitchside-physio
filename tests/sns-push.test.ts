import { afterEach, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import {
  createSnsPushTransport,
  type SnsPushConfiguration,
} from "../apps/api/src/sns-push.ts";
import { PushTransportError } from "../apps/api/src/push-transport.ts";
const config: SnsPushConfiguration = {
  region: "eu-west-1",
  accountId: "123456789012",
  androidApplication:
    "arn:aws:sns:eu-west-1:123456789012:app/GCM/pitchside-offline",
  iosApplication:
    "arn:aws:sns:eu-west-1:123456789012:app/APNS_SANDBOX/pitchside-offline",
  iosSandbox: true,
};
const transports: ReturnType<typeof createSnsPushTransport>[] = [];
afterEach(() => {
  transports.splice(0).forEach((t) => t.close());
  vi.restoreAllMocks();
});
const attempt = () => ({ jobId: randomUUID(), claimToken: randomUUID() });
const target = (platform: "ios" | "android" = "android") => ({
  platform,
  token: "a".repeat(80),
});
function provider(
  o: {
    account?: string;
    foreignEndpoint?: boolean;
    enabled?: boolean;
    wrongToken?: boolean;
    error?: string;
    status?: number;
    network?: boolean;
    empty?: boolean;
    productionIOS?: boolean;
  } = {},
) {
  const calls: { action: string; body: URLSearchParams }[] = [];
  let selected = config.androidApplication;
  const t = createSnsPushTransport(
    o.productionIOS
      ? {
          ...config,
          iosApplication: config.iosApplication.replace("APNS_SANDBOX", "APNS"),
          iosSandbox: false,
        }
      : config,
    {
      credentials: {
        accessKeyId: "OFFLINE_PUSH",
        secretAccessKey: "synthetic-offline-only",
      },
      requestHandler: {
        async handle(req: any) {
          const body = new URLSearchParams(Buffer.from(req.body).toString()),
            action = body.get("Action")!;
          calls.push({ action, body });
          let content = "";
          if (action === "GetCallerIdentity") {
            const account = o.account ?? config.accountId;
            content = `<Arn>arn:aws:iam::${account}:role/offline</Arn><UserId>offline</UserId><Account>${account}</Account>`;
          }
          if (action === "CreatePlatformEndpoint") {
            selected = body.get("PlatformApplicationArn")!;
            content = `<EndpointArn>${(o.foreignEndpoint ? selected.replace("123456789012", "987654321098") : selected).replace(":app/", ":endpoint/")}/12345678-1234-4234-9234-123456789012</EndpointArn>`;
          }
          if (action === "GetEndpointAttributes")
            content = `<Attributes><entry><key>Enabled</key><value>${o.enabled === false ? "false" : "true"}</value></entry><entry><key>Token</key><value>${o.wrongToken ? "b".repeat(80) : "a".repeat(80)}</value></entry></Attributes>`;
          if (action === "Publish") {
            if (o.network) throw Error("private upstream failure");
            if (o.error)
              return {
                response: {
                  statusCode: o.status ?? 400,
                  headers: { "content-type": "text/xml" },
                  body: Buffer.from(
                    `<ErrorResponse xmlns="https://sns.amazonaws.com/doc/2010-03-31/"><Error><Type>Sender</Type><Code>${o.error}</Code><Message>private upstream token text</Message></Error><RequestId>offline</RequestId></ErrorResponse>`,
                  ),
                },
              };
            content = o.empty ? "" : `<MessageId>${randomUUID()}</MessageId>`;
          }
          const namespace =
            action === "GetCallerIdentity"
              ? "https://sts.amazonaws.com/doc/2011-06-15/"
              : "https://sns.amazonaws.com/doc/2010-03-31/";
          return {
            response: {
              statusCode: 200,
              headers: { "content-type": "text/xml" },
              body: Buffer.from(
                `<${action}Response xmlns="${namespace}"><${action}Result>${content}</${action}Result><ResponseMetadata><RequestId>offline</RequestId></ResponseMetadata></${action}Response>`,
              ),
            },
          };
        },
      },
    },
  );
  transports.push(t);
  return { t, calls };
}
it("blocks non-intercepted local sending and rejects foreign application identity", () => {
  const old = process.env.APP_ENV;
  process.env.APP_ENV = "local";
  try {
    expect(() => createSnsPushTransport(config)).toThrow(PushTransportError);
    expect(() =>
      createSnsPushTransport({
        ...config,
        androidApplication: config.iosApplication,
      }),
    ).toThrow();
  } finally {
    process.env.APP_ENV = old;
  }
});
it.each(["android", "ios"] as const)(
  "serializes private-content-free %s push using the real SDK",
  async (platform) => {
    const { t, calls } = provider(),
      a = attempt();
    await t.prepare(target(platform), a);
    const notice = {
      notificationId: randomUUID(),
      recipientId: randomUUID(),
      expiresAt: Date.now() + 300000,
    };
    expect((await t.send(notice, a)).messageId).toBeTruthy();
    expect(calls.map((c) => c.action)).toEqual([
      "GetCallerIdentity",
      "CreatePlatformEndpoint",
      "GetEndpointAttributes",
      "Publish",
    ]);
    const p = calls[3].body;
    expect(p.has("TopicArn")).toBe(false);
    expect(p.has("PhoneNumber")).toBe(false);
    const m = JSON.parse(p.get("Message")!);
    expect(Object.keys(m).sort()).toEqual(
      ["default", platform === "ios" ? "APNS_SANDBOX" : "GCM"].sort(),
    );
    const data = JSON.parse(m[platform === "ios" ? "APNS_SANDBOX" : "GCM"]);
    expect(JSON.stringify(data)).toContain(notice.notificationId);
    expect(JSON.stringify(data)).not.toContain("href");
    if (platform === "android") {
      expect(data.fcmV1Message.message.android.notification.channel_id).toBe(
        "pitchside-updates",
      );
      expect(parseInt(data.fcmV1Message.message.android.ttl)).toBeGreaterThan(
        0,
      );
      expect(
        parseInt(data.fcmV1Message.message.android.ttl),
      ).toBeLessThanOrEqual(300);
    } else expect(data.aps.alert.title).toBe("Pitchside Physio");
    await expect(t.send(notice, a)).rejects.toMatchObject({
      outcome: "permanent",
    });
    expect(calls).toHaveLength(4);
  },
);
it("requires current verified account identity before endpoint calls", async () => {
  const { t, calls } = provider({ account: "987654321098" });
  await expect(t.prepare(target(), attempt())).rejects.toMatchObject({
    outcome: "permanent",
  });
  expect(calls).toHaveLength(1);
});
it("rejects an endpoint outside the pinned application without fetching it", async () => {
  const { t, calls } = provider({ foreignEndpoint: true });
  await expect(t.prepare(target(), attempt())).rejects.toMatchObject({
    outcome: "permanent",
  });
  expect(calls).toHaveLength(2);
});
it("does not re-enable disabled endpoints or overwrite mismatched tokens", async () => {
  for (const o of [{ enabled: false }, { wrongToken: true }]) {
    const { t, calls } = provider(o);
    await expect(t.prepare(target(), attempt())).rejects.toMatchObject({
      outcome: o.enabled === false ? "invalid_token" : "permanent",
    });
    expect(calls.map((c) => c.action)).not.toContain("SetEndpointAttributes");
  }
});
it.each([
  { error: "EndpointDisabledException", outcome: "invalid_token" },
  { error: "ThrottledException", status: 429, outcome: "retryable" },
  { error: "AuthorizationErrorException", status: 403, outcome: "permanent" },
  { error: "InternalErrorException", status: 500, outcome: "ambiguous" },
  { network: true, outcome: "ambiguous" },
  { empty: true, outcome: "ambiguous" },
])("classifies provider outcome safely: $outcome", async (o) => {
  const { t, calls } = provider(o),
    a = attempt();
  await t.prepare(target(), a);
  let caught: any;
  try {
    await t.send(
      {
        notificationId: randomUUID(),
        recipientId: randomUUID(),
        expiresAt: Date.now() + 300000,
      },
      a,
    );
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(PushTransportError);
  expect(caught.outcome).toBe(o.outcome);
  expect(caught.message).not.toContain("private");
  expect(calls.filter((c) => c.action === "Publish")).toHaveLength(1);
});

it.each(["android", "ios"] as const)(
  "%s TTL uses remaining lifetime and the exact platform attribute",
  async (platform) => {
    const { t, calls } = provider(),
      a = attempt();
    await t.prepare(target(platform), a);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    await t.send(
      {
        notificationId: randomUUID(),
        recipientId: randomUUID(),
        expiresAt: now + 17000,
      },
      a,
    );
    const p = calls.find((c) => c.action === "Publish")!.body;
    const attrs = Array.from(p.entries());
    const key =
      platform === "ios"
        ? "AWS.SNS.MOBILE.APNS_SANDBOX.TTL"
        : "AWS.SNS.MOBILE.FCM.TTL";
    const entry = attrs
      .find(([, v]) => v === key)![0]
      .replace(/Name$/, "Value.StringValue");
    expect(p.get(entry)).toBe("17");
    const m = JSON.parse(p.get("Message")!);
    expect(p.get("Message")).not.toContain("expiresAt");
    if (platform === "android")
      expect(JSON.parse(m.GCM).fcmV1Message.message.android.ttl).toBe("17s");
  },
);
it("production APNs uses its own TTL attribute instead of the sandbox attribute", async () => {
  const { t, calls } = provider({ productionIOS: true }),
    a = attempt();
  await t.prepare(target("ios"), a);
  await t.send(
    {
      notificationId: randomUUID(),
      recipientId: randomUUID(),
      expiresAt: Date.now() + 10000,
    },
    a,
  );
  const values = Array.from(
    calls.find((c) => c.action === "Publish")!.body.values(),
  );
  expect(values).toContain("AWS.SNS.MOBILE.APNS.TTL");
  expect(values).not.toContain("AWS.SNS.MOBILE.APNS_SANDBOX.TTL");
});
it("expired notices never reach Publish and cannot reuse the prepared attempt", async () => {
  const { t, calls } = provider(),
    a = attempt();
  await t.prepare(target(), a);
  const n = {
    notificationId: randomUUID(),
    recipientId: randomUUID(),
    expiresAt: Date.now() - 1,
  };
  await expect(t.send(n, a)).rejects.toMatchObject({ outcome: "expired" });
  await expect(
    t.send({ ...n, expiresAt: Date.now() + 300000 }, a),
  ).rejects.toMatchObject({ outcome: "permanent" });
  expect(calls.some((c) => c.action === "Publish")).toBe(false);
});
it("missing or invalid expiry is rejected without a provider call", async () => {
  for (const expiresAt of [undefined, NaN, Infinity]) {
    const { t, calls } = provider(),
      a = attempt();
    await t.prepare(target(), a);
    await expect(
      t.send(
        {
          notificationId: randomUUID(),
          recipientId: randomUUID(),
          expiresAt,
        } as any,
        a,
      ),
    ).rejects.toMatchObject({ outcome: "permanent" });
    expect(calls.some((c) => c.action === "Publish")).toBe(false);
  }
});
