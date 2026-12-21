import { offlineEmailCapacityPolicy } from "./helpers/email-capacity-policy.ts";
import fs from "node:fs";
import { parse } from "dotenv";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { remindDueIncidents } from "../apps/api/src/operational-incidents.ts";
import { randomUUID, createHash } from "node:crypto";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { createSesEmailTransport } from "../apps/api/src/ses-email.ts";
import {
  claimNextEmail,
  deliverClaimedEmail,
  recoverExpiredEmailClaims,
} from "../apps/api/src/events.ts";
import { reconcileLocalEmail } from "../apps/api/src/email-reconciliation.ts";
import { readAdminQueue } from "../apps/api/src/admin-queues.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
import { deleteLocalCaptures } from "./helpers/local-captures.ts";
const configuration = {
  region: "eu-west-1",
  accountId: "123456789012",
  configurationSet: "pitchside-local-contract",
};
const credentials = {
  accessKeyId: "OFFLINE_TEST_KEY",
  secretAccessKey: "offline-synthetic-secret",
};
const transports: ReturnType<typeof createSesEmailTransport>[] = [];
let f: RefundFixture;
const deliveries: string[] = [],
  events: string[] = [];
const capacityPolicy = offlineEmailCapacityPolicy();
beforeAll(async () => {
  await capacityPolicy.setup();
  f = await createRefundFixture();
});
afterAll(async () => {
  transports.forEach((t) => t.close());
  const captures = new Set<string>();
  await transaction(async (db) => {
    const ids = (
      await rows(
        db,
        "select id from private.outbox where id=any($1::uuid[]) or resource_id=any($2::uuid[]) for update",
        [events, deliveries],
      )
    ).map((e) => e.id);
    for (const d of await rows(
      db,
      "select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=any($1::uuid[]) and coalesce(d.email_provider,'mailpit')='mailpit' and d.smtp_message_id is not null",
      [ids],
    )) {
      const c = await findLocalCapture(d);
      if (c.outcome === "matched") captures.add(c.capture_id);
    }
    await db.query(
      "delete from private.audit where resource_id=any($1::uuid[])",
      [deliveries],
    );
    await db.query(
      "delete from private.deliveries where notification_id in(select id from public.notifications where event_id=any($1::uuid[]))",
      [ids],
    );
    await db.query(
      "delete from public.notifications where event_id=any($1::uuid[])",
      [ids],
    );
    await db.query("delete from private.outbox where id=any($1::uuid[])", [
      ids,
    ]);
  });
  await deleteLocalCaptures(captures);
  const sourceKeys = [
    ...new Set(
      transports.map((t) => createHash("sha256").update(t.scope).digest("hex")),
    ),
  ];
  const incidents = (
    await rows(
      pool,
      "select id from private.operational_incidents where kind='ops.email_blocked' and source_key=any($1::text[])",
      [sourceKeys],
    )
  ).map((r) => r.id);
  await cleanupRefundFixture(f, { resources: incidents });
  await pool.query(
    "delete from private.operational_incidents where id=any($1::uuid[])",
    [incidents],
  );
  await pool.query(
    "delete from private.email_provider_health where source_key=any($1::text[])",
    [sourceKeys],
  );
  await capacityPolicy.cleanup();
  await pool.end();
});
async function fixture(category = "SECURITY") {
  return transaction(async (db) => {
    const event = await one(
      db,
      "insert into private.outbox(event_type,resource_type,resource_id,recipient_ids,processed_at) values('preferences.changed','profile',$1,$2,now()) returning id",
      [f.people.requester.id, [f.people.requester.id]],
    );
    events.push(event.id);
    const n = await one(
      db,
      "insert into public.notifications(event_id,user_id,title,body,href,category) values($1,$2,'SES synthetic contract','Private local fixture','/profile',$3) returning id",
      [event.id, f.people.requester.id, category],
    );
    const d = await one(
      db,
      "insert into private.deliveries(notification_id,user_id,channel,status,attempts,claim_token,claimed_at,lease_expires_at) values($1,$2,'email','sending',1,gen_random_uuid(),now(),now()+interval '60 seconds') returning id,attempts,claim_token",
      [n.id, f.people.requester.id],
    );
    deliveries.push(d.id);
    return d;
  });
}
const state = (id: string) =>
  one(pool, "select * from private.deliveries where id=$1", [id]);
type Options = {
  account?: string;
  stsError?: boolean;
  status?: number;
  name?: string;
  empty?: boolean;
  error?: Error;
  onSTS?: () => Promise<void>;
  onSES?: () => Promise<void>;
};
function provider(o: Options = {}, config = configuration) {
  const requests: any[] = [];
  const messageId = `offline-ses-${randomUUID()}`;
  const handler = {
    handle: async (request: any) => {
      requests.push(request);
      const sts = request.hostname.startsWith("sts.");
      if (sts) {
        await o.onSTS?.();
        if (o.stsError) throw new Error("Private STS failure payload");
        const account = o.account || configuration.accountId;
        return {
          response: {
            statusCode: 200,
            headers: { "content-type": "text/xml" },
            body: Buffer.from(
              `<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><GetCallerIdentityResult><Arn>arn:aws:iam::${account}:role/offline-worker</Arn><UserId>offline</UserId><Account>${account}</Account></GetCallerIdentityResult><ResponseMetadata><RequestId>offline</RequestId></ResponseMetadata></GetCallerIdentityResponse>`,
            ),
          },
        };
      }
      await o.onSES?.();
      if (o.error) throw o.error;
      return {
        response: {
          statusCode: o.status || 200,
          headers: {
            "content-type": "application/json",
            ...(o.name ? { "x-amzn-errortype": o.name } : {}),
          },
          body: Buffer.from(
            JSON.stringify(
              o.name
                ? {
                    __type: o.name,
                    message: "PRIVATE provider details must never persist",
                  }
                : o.empty
                  ? {}
                  : { MessageId: messageId },
            ),
          ),
        },
      };
    },
  };
  const t = createSesEmailTransport(config, {
    requestHandler: handler,
    credentials,
  });
  transports.push(t);
  return {
    t,
    requests,
    messageId,
    sends: () => requests.filter((r) => !r.hostname.startsWith("sts.")),
  };
}
async function post(path: string, token?: string, body = {}) {
  return fetch(`http://localhost:4100/api/v1/admin${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}
describe("SES transport through the fenced email worker; SDK HTTP intercepted offline", () => {
  it("refuses local network activation, invalid configuration and caller-controlled sender configuration", () => {
    expect(() => createSesEmailTransport(configuration)).toThrow("permanent");
    for (const change of [
      { accountId: "wrong" },
      { region: "eu-west-1\n" },
      { configurationSet: "x/y" },
      { from: "other@example.test" },
    ])
      expect(() =>
        createSesEmailTransport({ ...configuration, ...change } as any, {
          requestHandler: { handle: vi.fn() },
          credentials,
        }),
      ).toThrow("permanent");
  });
  it("serializes a signed, single-recipient SDK request with pinned identity and non-secret correlation tags", async () => {
    const d = await fixture(),
      p = provider();
    await deliverClaimedEmail(d, p.t);
    expect(p.requests).toHaveLength(2);
    expect(p.sends()).toHaveLength(1);
    const req = p.sends()[0],
      body = JSON.parse(
        typeof req.body === "string"
          ? req.body
          : new TextDecoder().decode(req.body),
      );
    expect(req.hostname).toBe("email.eu-west-1.amazonaws.com");
    expect(req.path).toBe("/v2/email/outbound-emails");
    expect(req.headers.authorization).toContain("Credential=OFFLINE_TEST_KEY/");
    expect(body).toMatchObject({
      FromEmailAddress: "Pitchside Physio <support@example.test>",
      FromEmailAddressIdentityArn:
        "arn:aws:ses:eu-west-1:123456789012:identity/pitchsidephysio.ie",
      ConfigurationSetName: configuration.configurationSet,
      Destination: { ToAddresses: [f.people.requester.email] },
      EmailTags: [
        { Name: "pitchside_delivery", Value: d.id },
        { Name: "pitchside_attempt", Value: d.claim_token },
      ],
    });
    expect(body.Destination).not.toHaveProperty("CcAddresses");
    expect(body.Content.Simple.Body.Text.Data).toContain("Local development");
    const stored = await state(d.id);
    expect(stored).toMatchObject({
      status: "accepted",
      email_provider: "ses",
      email_provider_scope: p.t.scope,
      provider_id: p.messageId,
      claim_token: null,
      capture_id: null,
    });
    expect(JSON.stringify(stored)).not.toContain(credentials.secretAccessKey);
    await deliverClaimedEmail(d, p.t);
    expect(p.sends()).toHaveLength(1);
  });
  it("holds a different AWS account before any send and stores no provider details", async () => {
    const d = await fixture(),
      p = provider({ account: "999999999999" });
    await deliverClaimedEmail(d, p.t);
    expect(p.sends()).toHaveLength(0);
    expect(await state(d.id)).toMatchObject({
      status: "failed",
      smtp_started_at: null,
    });
  });
  it("requeues a failed read-only identity check without marking send as started", async () => {
    const d = await fixture(),
      p = provider({ stsError: true });
    await deliverClaimedEmail(d, p.t);
    expect(await state(d.id)).toMatchObject({
      status: "queued",
      email_provider: "ses",
      smtp_started_at: null,
      error: "SES preflight unavailable before send",
    });
    expect(p.sends()).toHaveLength(0);
    await pool.query(
      "update private.deliveries set next_attempt_at=now()-interval '1 second' where id=$1",
      [d.id],
    );
    expect(await claimNextEmail(d.id)).toBeNull();
    const claimed = await claimNextEmail(d.id, "ses");
    expect(claimed).not.toBeNull();
    await deliverClaimedEmail(claimed!, provider().t);
    expect((await state(d.id)).status).toBe("accepted");
  });
  it("retries explicit throttling through the durable queue, with SDK retries disabled", async () => {
    const d = await fixture(),
      p = provider({ status: 429, name: "TooManyRequestsException" });
    await deliverClaimedEmail(d, p.t);
    const s = await state(d.id);
    expect(s.status).toBe("queued");
    expect(p.sends()).toHaveLength(1);
    expect(new Date(s.next_attempt_at).getTime()).toBeGreaterThan(Date.now());
    await pool.query(
      "update private.deliveries set status='failed' where id=$1",
      [d.id],
    );
  });
  it("holds definitive sender rejection instead of endlessly retrying or persisting raw errors", async () => {
    const d = await fixture(),
      p = provider({ status: 400, name: "MessageRejected" });
    await deliverClaimedEmail(d, p.t);
    const s = await state(d.id);
    expect(s.status).toBe("failed");
    expect(JSON.stringify(s)).not.toContain("PRIVATE");
    expect(p.sends()).toHaveLength(1);
  });
  it("holds server failures, connection loss and malformed acceptance without hidden retry", async () => {
    for (const o of [
      { status: 500, name: "InternalServiceError" },
      {
        error: Object.assign(new Error("Private reset"), {
          code: "ECONNECTION",
        }),
      },
      { empty: true },
    ]) {
      const d = await fixture(),
        p = provider(o);
      await deliverClaimedEmail(d, p.t);
      expect((await state(d.id)).status).toBe("ambiguous");
      expect(p.sends()).toHaveLength(1);
      expect(await claimNextEmail(d.id, "ses")).toBeNull();
    }
  });
  it("does not switch a rejected retry to another account, region or configuration set", async () => {
    for (const changed of [
      { accountId: "999999999999" },
      { region: "eu-central-1" },
      { configurationSet: "another-set" },
    ]) {
      const d = await fixture(),
        p = provider({ stsError: true });
      await deliverClaimedEmail(d, p.t);
      await pool.query(
        "update private.deliveries set next_attempt_at=now() where id=$1",
        [d.id],
      );
      const claim = await claimNextEmail(d.id, "ses"),
        other = provider({}, { ...configuration, ...changed });
      await deliverClaimedEmail(claim!, other.t);
      expect(other.requests).toHaveLength(0);
      expect(await state(d.id)).toMatchObject({
        status: "failed",
        email_provider_scope: p.t.scope,
      });
    }
  });
  it("rechecks changed preferences and account state after the STS response, before sending", async () => {
    const user = f.people.requester.id,
      prior = await one(
        pool,
        "select notifications,account_state from public.profiles where id=$1",
        [user],
      );
    try {
      const d = await fixture("MESSAGE"),
        p = provider({
          onSTS: async () => {
            await pool.query(
              "update public.profiles set notifications=jsonb_set(notifications,'{messages}','false') where id=$1",
              [user],
            );
          },
        });
      await deliverClaimedEmail(d, p.t);
      expect(p.sends()).toHaveLength(0);
      expect((await state(d.id)).status).toBe("suppressed");
      await pool.query(
        "update public.profiles set notifications=$2 where id=$1",
        [user, prior.notifications],
      );
      const second = await fixture(),
        s = provider({
          onSTS: async () => {
            await pool.query(
              "update public.profiles set account_state='closing' where id=$1",
              [user],
            );
          },
        });
      await deliverClaimedEmail(second, s.t);
      expect(s.sends()).toHaveLength(0);
      expect((await state(second.id)).status).toBe("suppressed");
    } finally {
      await pool.query(
        "update public.profiles set notifications=$2,account_state=$3 where id=$1",
        [user, prior.notifications, prior.account_state],
      );
    }
  });
  it("fences an expired lease during provider IO and never repeats a possible accepted send", async () => {
    const d = await fixture(),
      p = provider({
        onSES: async () => {
          await pool.query(
            "update private.deliveries set lease_expires_at=now()-interval '1 second' where id=$1",
            [d.id],
          );
          await recoverExpiredEmailClaims();
        },
      });
    await deliverClaimedEmail(d, p.t);
    expect(await state(d.id)).toMatchObject({
      status: "ambiguous",
      provider_id: null,
    });
    await deliverClaimedEmail(d, p.t);
    expect(p.sends()).toHaveLength(1);
  });
  it("does not send after its lease expired during account verification", async () => {
    const d = await fixture(),
      p = provider({
        onSTS: async () => {
          await pool.query(
            "update private.deliveries set lease_expires_at=now()-interval '1 second' where id=$1",
            [d.id],
          );
        },
      });
    await deliverClaimedEmail(d, p.t);
    expect(p.sends()).toHaveLength(0);
    await recoverExpiredEmailClaims();
    expect(await state(d.id)).toMatchObject({
      status: "queued",
      smtp_started_at: null,
    });
    await pool.query(
      "update private.deliveries set status='failed' where id=$1",
      [d.id],
    );
  });
  it("requires separate single-use account verification for concurrent sends and rejects CC/attachments", async () => {
    const p = provider(),
      mail = {
        from: "Pitchside Physio <support@example.test>",
        to: "fixture@example.test",
        subject: "Synthetic",
        text: "Text",
        html: "<p>Text</p>",
      };
    const a = { deliveryId: randomUUID(), claimToken: randomUUID() },
      b = { deliveryId: randomUUID(), claimToken: randomUUID() };
    await expect(p.t.send(mail, a)).rejects.toMatchObject({
      outcome: "permanent",
    });
    await Promise.all([p.t.prepare!(a), p.t.prepare!(b)]);
    await Promise.all([p.t.send(mail, a), p.t.send(mail, b)]);
    expect(p.sends()).toHaveLength(2);
    await expect(p.t.send(mail, a)).rejects.toMatchObject({
      outcome: "permanent",
    });
    for (const extras of [
      { cc: "other@example.test" },
      { attachments: [{ path: "/private/file" }] },
      { from: "other@example.test" },
      { to: ["a@example.test", "b@example.test"] },
    ]) {
      await p.t.prepare!(a);
      await expect(p.t.send({ ...mail, ...extras }, a)).rejects.toMatchObject({
        outcome: "permanent",
      });
    }
    expect(p.sends()).toHaveLength(2);
  });
  it("denies Mailpit reconciliation and exposes honest provider-aware administrator projections", async () => {
    const d = await fixture(),
      p = provider({ empty: true });
    await deliverClaimedEmail(d, p.t);
    const lookup = vi.fn(async () => ({
      outcome: "matched" as const,
      capture_id: "must-not-trust",
    }));
    await expect(
      reconcileLocalEmail(d.id, f.people.admin.id, lookup),
    ).rejects.toMatchObject({ status: 409 });
    expect(lookup).not.toHaveBeenCalled();
    const q = await readAdminQueue("deliveries", {
      filter: "ambiguous",
      q: d.id,
    });
    expect(JSON.stringify(q)).toContain("ses");
    expect(JSON.stringify(q)).not.toContain(p.t.scope);
    expect(JSON.stringify(q)).toContain('"has_attempt_snapshot":false');
  });
  it("stops repeated SES throttling at the shared attempt limit and preserves a Mailpit binding", async () => {
    const d = await fixture(),
      p = provider({ status: 429, name: "TooManyRequestsException" });
    await pool.query("update private.deliveries set attempts=6 where id=$1", [
      d.id,
    ]);
    await deliverClaimedEmail({ ...d, attempts: 6 }, p.t);
    expect((await state(d.id)).status).toBe("failed");
    expect(p.sends()).toHaveLength(1);
    const local = await fixture(),
      other = provider();
    await pool.query(
      "update private.deliveries set email_provider='mailpit',email_provider_scope='local' where id=$1",
      [local.id],
    );
    await deliverClaimedEmail(local, other.t);
    expect(other.requests).toHaveLength(0);
    expect(await state(local.id)).toMatchObject({
      status: "failed",
      email_provider: "mailpit",
      email_provider_scope: "local",
    });
  });
  it("never searches Mailpit for a SES attempt, even through the evidence adapter directly", async () => {
    const request = vi.fn<typeof fetch>();
    expect(
      await findLocalCapture(
        {
          email_provider: "ses",
          smtp_message_id: "synthetic",
          smtp_recipient: "fixture@example.test",
          smtp_content_hash: "0".repeat(64),
        },
        request,
      ),
    ).toEqual({ outcome: "unavailable" });
    expect(request).not.toHaveBeenCalled();
  });
  it("enforces role/MFA and blocks SES retry/reconciliation server-side even when manually requested", async () => {
    const d = await fixture(),
      p = provider({ status: 400, name: "MessageRejected" });
    await deliverClaimedEmail(d, p.t);
    for (const actor of [
      undefined,
      f.people.requester,
      f.people.practitioner,
      f.people.password,
    ]) {
      for (const action of ["retry", "reconcile"])
        expect([401, 403]).toContain(
          (await post(`/deliveries/${d.id}/${action}`, actor?.token)).status,
        );
    }
    for (const action of ["retry", "reconcile"])
      expect(
        (await post(`/deliveries/${d.id}/${action}`, f.people.admin.token))
          .status,
      ).toBe(409);
    expect(
      (
        await post(`/deliveries/${d.id}/retry`, f.people.admin.token, {
          email_provider: "mailpit",
        })
      ).status,
    ).toBe(400);
    expect((await state(d.id)).status).toBe("failed");
    expect(p.sends()).toHaveLength(1);
  });
});

const isolatedConfig = () => ({
  ...configuration,
  configurationSet: `health-${randomUUID()}`,
});
const sourceKey = (scope: string) =>
  createHash("sha256").update(scope).digest("hex");
const incident = (scope: string) =>
  one(
    pool,
    "select * from private.operational_incidents where kind='ops.email_blocked' and source_key=$1",
    [sourceKey(scope)],
  );
const health = (scope: string) =>
  one(pool, "select * from private.email_provider_health where source_key=$1", [
    sourceKey(scope),
  ]);
const incidentEvents = (id: string, type: string) =>
  rows(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type=$2 order by created_at",
    [id, type],
  );

describe("source-bound email blockage incidents", () => {
  it("opens once for paused sending, reminds, acknowledges, recovers on acceptance and reopens a new cycle", async () => {
    const config = isolatedConfig();
    const blocked = provider(
      { status: 400, name: "SendingPausedException" },
      config,
    );
    await deliverClaimedEmail(await fixture(), blocked.t);
    const first = await incident(blocked.t.scope);
    expect(first).toMatchObject({
      kind: "ops.email_blocked",
      status: "open",
      cycle: 1,
      component: "email",
    });
    const initial = (await incidentEvents(first.id, "ops.email_blocked"))[0];
    const capture = await waitForNotificationCapture(
      initial.id,
      f.people.admin.id,
    );
    expect(capture.delivery.href).toBe("/admin?tab=incidents");
    expect(
      await rows(
        pool,
        "select user_id from public.notifications where event_id=$1 and user_id=$2",
        [initial.id, f.people.requester.id],
      ),
    ).toHaveLength(0);
    await deliverClaimedEmail(await fixture(), blocked.t);
    expect(await incidentEvents(first.id, "ops.email_blocked")).toHaveLength(1);
    await pool.query(
      "update private.operational_incidents set acknowledgement_due_at=clock_timestamp()-interval '1 second' where id=$1",
      [first.id],
    );
    await Promise.all([remindDueIncidents(), remindDueIncidents()]);
    const reminders = await incidentEvents(
      first.id,
      "ops.urgent_notice_unacknowledged",
    );
    expect(reminders).toHaveLength(1);
    await waitForNotificationCapture(reminders[0].id, f.people.admin.id);
    expect(
      (
        await post(`/incidents/${first.id}/acknowledge`, f.people.admin.token, {
          revision: 1,
          reason: "Reviewing the simulated email sending blockage",
        })
      ).status,
    ).toBe(200);
    await deliverClaimedEmail(await fixture(), provider({}, config).t);
    expect(await incident(blocked.t.scope)).toMatchObject({
      status: "recovered",
      cycle: 1,
    });
    const recovered = (
      await incidentEvents(first.id, "ops.incident_recovered")
    )[0];
    expect(
      (await waitForNotificationCapture(recovered.id, f.people.admin.id))
        .delivery.href,
    ).toBe("/admin?tab=incidents&filter=recovered");
    await deliverClaimedEmail(
      await fixture(),
      provider({ status: 400, name: "AccountSuspendedException" }, config).t,
    );
    expect(await incident(blocked.t.scope)).toMatchObject({
      status: "open",
      cycle: 2,
    });
    expect(await incidentEvents(first.id, "ops.email_blocked")).toHaveLength(2);
    expect(JSON.stringify(await incident(blocked.t.scope))).not.toContain(
      "PRIVATE",
    );
  }, 30000);
  it("detects an unverified sending domain but does not treat message rejection, throttling, timeouts or identity failures as account blockage", async () => {
    const p = provider(
      { status: 400, name: "MailFromDomainNotVerifiedException" },
      isolatedConfig(),
    );
    await deliverClaimedEmail(await fixture(), p.t);
    expect((await incident(p.t.scope)).status).toBe("open");
    for (const options of [
      { status: 400, name: "MessageRejected" },
      { status: 429, name: "TooManyRequestsException" },
      { status: 500, name: "SendingPausedException" },
      { error: new Error("PRIVATE timeout") },
      { stsError: true },
      { account: "999999999999" },
    ]) {
      const other = provider(options, isolatedConfig());
      await deliverClaimedEmail(await fixture(), other.t);
      expect(await incident(other.t.scope)).toBeUndefined();
      expect(await health(other.t.scope)).toBeUndefined();
    }
  });
  it("does not emit new blockage incidents from operational alert transport", async () => {
    const d = await fixture(),
      p = provider(
        { status: 400, name: "SendingPausedException" },
        isolatedConfig(),
      );
    await pool.query(
      "update private.outbox set event_type='ops.provider_outage',recipient_ids=$2 where id=(select n.event_id from public.notifications n join private.deliveries d on d.notification_id=n.id where d.id=$1)",
      [d.id, [f.people.admin.id]],
    );
    await pool.query(
      "update public.notifications set user_id=$2 where id=(select notification_id from private.deliveries where id=$1)",
      [d.id, f.people.admin.id],
    );
    await pool.query("update private.deliveries set user_id=$2 where id=$1", [
      d.id,
      f.people.admin.id,
    ]);
    await deliverClaimedEmail(d, p.t);
    expect((await state(d.id)).status).toBe("failed");
    expect(p.sends()).toHaveLength(1);
    expect(await health(p.t.scope)).toBeUndefined();
    expect(await incident(p.t.scope)).toBeUndefined();
    expect(
      await rows(
        pool,
        "select id from private.outbox where resource_id=$1 and event_type='ops.delivery_dead_letter'",
        [d.id],
      ),
    ).toHaveLength(0);
  });
  it.each([false, true])(
    "fences late older failures after newer success, including retained watermark after deletion=%s",
    async (removeNewer) => {
      const config = isolatedConfig();
      let release!: () => void, entered!: () => void;
      const ready = new Promise<void>((r) => (entered = r)),
        gate = new Promise<void>((r) => (release = r));
      const older = provider(
        {
          status: 400,
          name: "SendingPausedException",
          onSES: async () => {
            entered();
            await gate;
          },
        },
        config,
      );
      const oldDelivery = await fixture();
      const pending = deliverClaimedEmail(oldDelivery, older.t);
      try {
        await ready;
        const newer = await fixture();
        await deliverClaimedEmail(newer, provider({}, config).t);
        if (removeNewer)
          await pool.query("delete from private.deliveries where id=$1", [
            newer.id,
          ]);
      } finally {
        release();
        await pending;
      }
      expect(await health(older.t.scope)).toMatchObject({
        outcome: "accepted",
      });
      expect(await incident(older.t.scope)).toBeUndefined();
      expect((await state(oldDelivery.id)).status).toBe("failed");
    },
  );
  it("does not let an older accepted request recover a newer blocked source", async () => {
    const config = isolatedConfig();
    let release!: () => void, entered!: () => void;
    const ready = new Promise<void>((r) => (entered = r)),
      gate = new Promise<void>((r) => (release = r));
    const older = provider(
      {
        onSES: async () => {
          entered();
          await gate;
        },
      },
      config,
    );
    const pending = deliverClaimedEmail(await fixture(), older.t);
    try {
      await ready;
      await deliverClaimedEmail(
        await fixture(),
        provider({ status: 400, name: "SendingPausedException" }, config).t,
      );
    } finally {
      release();
      await pending;
    }
    expect(await health(older.t.scope)).toMatchObject({ outcome: "blocked" });
    expect((await incident(older.t.scope)).status).toBe("open");
  });
  it("cannot use an expired delivery claim as fresh recovery evidence and keeps evidence immutable", async () => {
    const config = isolatedConfig(),
      blocked = provider(
        { status: 400, name: "SendingPausedException" },
        config,
      );
    await deliverClaimedEmail(await fixture(), blocked.t);
    const d = await fixture(),
      accepted = provider(
        {
          onSES: async () => {
            await pool.query(
              "update private.deliveries set lease_expires_at=clock_timestamp()-interval '1 second' where id=$1",
              [d.id],
            );
          },
        },
        config,
      );
    await deliverClaimedEmail(d, accepted.t);
    expect((await incident(blocked.t.scope)).status).toBe("open");
    expect(await health(blocked.t.scope)).toMatchObject({ outcome: "blocked" });
    const a = await one(
      pool,
      "select * from private.email_provider_attempts where id=$1",
      [d.claim_token],
    );
    expect(a.health_outcome).toBeNull();
    await expect(
      pool.query(
        "update private.email_provider_attempts set observation_revision=observation_revision+1 where id=$1",
        [a.id],
      ),
    ).rejects.toThrow("immutable");
    const confirmed = await fixture();
    await deliverClaimedEmail(confirmed, provider({}, config).t);
    await expect(
      pool.query(
        "update private.email_provider_attempts set health_outcome='blocked' where id=$1",
        [confirmed.claim_token],
      ),
    ).rejects.toThrow("immutable");
  });
});

it("persists a blocked-source incident through the restricted runtime database role", async () => {
  const d = await fixture(),
    config = isolatedConfig(),
    p = provider({}, config);
  const script = `import {pool} from './apps/api/src/db.ts';import {deliverClaimedEmail} from './apps/api/src/events.ts';import {EmailTransportError} from './apps/api/src/email-transport.ts';try{await deliverClaimedEmail(${JSON.stringify(d)},{kind:'ses',scope:${JSON.stringify(p.t.scope)},send:async()=>{throw new EmailTransportError('permanent','blocked')}});}finally{await pool.end()}`;
  await promisify(execFile)(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", script],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        ...parse(fs.readFileSync(".env.local")),
        PITCHSIDE_DB_CONTEXT: "runtime",
      },
      timeout: 15000,
    },
  );
  expect((await state(d.id)).status).toBe("failed");
  expect(await health(p.t.scope)).toMatchObject({ outcome: "blocked" });
  expect(await incident(p.t.scope)).toMatchObject({
    status: "open",
    kind: "ops.email_blocked",
  });
});
it("does not expose private provider health to authenticated browser sessions", async () => {
  await expect(
    transaction(async (db) => {
      await db.query("set local role authenticated");
      await db.query("select * from private.email_provider_health");
    }),
  ).rejects.toThrow(/permission denied/);
});
it("serializes Auth family metadata without including credential content in SES tags", async () => {
  const p = provider(),
    attempt = {
      deliveryId: randomUUID(),
      claimToken: randomUUID(),
      family: "auth" as const,
    };
  await p.t.prepare!(attempt);
  await p.t.send(
    {
      from: "Pitchside Physio <support@example.test>",
      to: "synthetic-auth@example.test",
      subject: "Your local code",
      text: "Synthetic code 123456",
      html: "<p>Synthetic code 123456</p>",
    },
    attempt,
  );
  const body = JSON.parse(String(p.sends()[0].body));
  expect(body.EmailTags).toEqual([
    { Name: "pitchside_delivery", Value: attempt.deliveryId },
    { Name: "pitchside_attempt", Value: attempt.claimToken },
    { Name: "pitchside_family", Value: "auth" },
  ]);
  expect(JSON.stringify(body.EmailTags)).not.toContain("123456");
});
