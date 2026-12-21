import { beforeAll, beforeEach, afterAll, it, expect } from "vitest";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { registerDevice } from "../apps/api/src/push-devices.ts";
import {
  planPush,
  claimPush,
  deliverPush,
} from "../apps/api/src/push-delivery.ts";
import { PushTransportError } from "../apps/api/src/push-transport.ts";
import { applyPushFeedback } from "../apps/api/src/push-feedback.ts";
import { normalizePushLogs } from "../apps/api/src/push-feedback-normalize.ts";
import { createPushFeedbackForwarder } from "../apps/api/src/push-feedback-forwarder.ts";
import { createPushFeedbackWorker } from "../apps/api/src/push-feedback-worker.ts";
import { pushFeedbackPolicy } from "../apps/api/src/push-feedback-source.ts";
import { readAdminQueue } from "../apps/api/src/admin-queues.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import {
  pushFeedbackConfiguration as config,
  pushFeedbackTestSource as source,
  cloudwatchBatch,
  providerLog,
} from "./helpers/push-feedback.ts";
let f: RefundFixture;
const workers: { close(): void }[] = [];
const parentIds: string[] = [];
beforeAll(async () => {
  f = await createRefundFixture();
  await pool.query(
    "update public.profiles set notifications=jsonb_set(notifications,'{push}','true') where id=$1",
    [f.people.requester.id],
  );
});
beforeEach(async () => {
  await pool.query(
    "update private.device_tokens set enabled=false,session_id=null,revision=revision+1 where user_id=$1",
    [f.people.requester.id],
  );
});
afterAll(async () => {
  workers.forEach((w) => w.close());
  await pool.query(
    "delete from private.push_feedback_holds where queue_arn=$1",
    [source.queueArn],
  );
  await pool.query("delete from private.device_tokens where user_id=$1", [
    f.people.requester.id,
  ]);
  await cleanupRefundFixture(f, { resources: parentIds });
  await pool.end();
});
async function fixture(uncertain = false) {
  await pool.query(
    "update private.device_tokens set enabled=false,session_id=null,revision=revision+1 where user_id=$1",
    [f.people.requester.id],
  );
  const u = f.people.requester,
    sid = JSON.parse(
      Buffer.from(u.token.split(".")[1], "base64url").toString(),
    ).session_id;
  const input = {
    platform: "android" as const,
    token: randomBytes(60).toString("hex"),
    installation_id: randomUUID(),
    installation_secret: randomBytes(32).toString("hex"),
    permission: "granted" as const,
    intent: "enable" as const,
  };
  const device = await registerDevice(u.id, sid, input);
  const parent = await transaction(async (db) => {
    const e = await one(
      db,
      "insert into private.outbox(event_type,resource_type,resource_id,recipient_ids,processed_at) values('preferences.changed','profile',$1,$2,now()) returning id",
      [u.id, [u.id]],
    );
    const n = await one(
      db,
      "insert into public.notifications(event_id,user_id,title,body,href,category) values($1,$2,'Push feedback fixture','Local synthetic feedback','/profile','SECURITY') returning id",
      [e.id, u.id],
    );
    return one(
      db,
      "insert into private.deliveries(notification_id,user_id,channel,status) values($1,$2,'push','unsupported') returning id",
      [n.id, u.id],
    );
  });
  parentIds.push(parent.id);
  const [id] = await planPush(parent.id, source.push.scope),
    claim = (await claimPush(source.push.scope, id))!;
  const providerId = randomUUID(),
    endpoint =
      config.push.androidApplication.replace(":app/", ":endpoint/") +
      "/" +
      randomUUID();
  await deliverPush(claim, {
    kind: "sns",
    scope: source.push.scope,
    prepare: async () => ({ endpoint }),
    send: async () => {
      if (uncertain) throw new PushTransportError("ambiguous");
      return { messageId: providerId };
    },
  });
  return {
    id,
    parent: parent.id,
    claim,
    providerId,
    endpoint,
    device,
    input,
    sid,
    user: u.id,
  };
}
const state = (id: string) =>
  one(pool, "select * from private.push_jobs where id=$1", [id]);
const deviceState = (id: string) =>
  one(pool, "select * from private.device_tokens where id=$1", [id]);
function receipt(
  x: Awaited<ReturnType<typeof fixture>>,
  status = "SUCCESS",
  invalid = false,
) {
  const raw = providerLog({
    id: x.providerId,
    endpoint: x.endpoint,
    token: x.input.token,
    status,
    invalid,
  });
  return {
    id: randomUUID(),
    body: JSON.stringify(normalizePushLogs(source, cloudwatchBatch([raw]))[0]),
  };
}
it("records service acceptance separately from device delivery and deduplicates concurrent SQS copies", async () => {
  const x = await fixture(),
    m = receipt(x);
  expect(
    (
      await Promise.all([
        applyPushFeedback(source, m),
        applyPushFeedback(source, { ...m, id: randomUUID() }),
      ])
    ).sort(),
  ).toEqual(["applied", "duplicate"]);
  expect(await state(x.id)).toMatchObject({
    status: "accepted",
    feedback_status: "service_accepted",
  });
  expect(
    (
      await rows(
        pool,
        "select * from private.push_receipts where attempt_id=$1",
        [x.claim.claimToken],
      )
    ).length,
  ).toBe(1);
});
it("failure flags the batch without replaying a publish or rewriting immutable acceptance", async () => {
  const x = await fixture();
  expect(await applyPushFeedback(source, receipt(x, "FAILURE"))).toBe(
    "applied",
  );
  expect(await state(x.id)).toMatchObject({
    status: "failed",
    feedback_status: "failed",
    attempts: 1,
  });
  expect(
    await one(pool, "select status,error from private.deliveries where id=$1", [
      x.parent,
    ]),
  ).toMatchObject({ status: "failed", error: "PUSH_PROVIDER_DELIVERY_FAILED" });
  expect(
    await one(
      pool,
      "select outcome,provider_id from private.push_attempts where id=$1",
      [x.claim.claimToken],
    ),
  ).toEqual({ outcome: "accepted", provider_id: x.providerId });
  expect(await claimPush(source.push.scope, x.id)).toBeUndefined();
});
it("revokes only the exact device revision on explicit unregistered feedback", async () => {
  const x = await fixture();
  await applyPushFeedback(source, receipt(x, "FAILURE", true));
  expect(await deviceState(x.device.id)).toMatchObject({
    enabled: false,
    session_id: null,
    revision: x.device.revision + 1,
  });
});
it("late invalid-token feedback preserves a newer registration even if the token value is reused", async () => {
  const x = await fixture();
  await registerDevice(x.user, x.sid, {
    ...x.input,
    intent: "refresh",
    revision: x.device.revision,
  });
  await applyPushFeedback(source, receipt(x, "FAILURE", true));
  expect(await deviceState(x.device.id)).toMatchObject({
    enabled: true,
    revision: x.device.revision + 1,
  });
});
it("missing logged token does not revoke the current device", async () => {
  const x = await fixture(),
    m = receipt(x, "FAILURE", true),
    n = JSON.parse(m.body);
  n.result.tokenHash = null;
  m.body = JSON.stringify(n);
  expect(await applyPushFeedback(source, m)).toBe("applied");
  expect((await deviceState(x.device.id)).enabled).toBe(true);
});
it("conflicting success/failure receipts remain held in both orders and cannot automatically clear review", async () => {
  for (const order of [
    ["SUCCESS", "FAILURE"],
    ["FAILURE", "SUCCESS"],
  ]) {
    const x = await fixture(),
      first = receipt(x, order[0]),
      second = receipt(x, order[1]);
    expect(await applyPushFeedback(source, first)).toBe("applied");
    expect(await applyPushFeedback(source, second)).toBe("held");
    expect(await applyPushFeedback(source, second)).toBe("held");
    expect(await state(x.id)).toMatchObject({
      status: "ambiguous",
      feedback_status: "review",
    });
    expect(await claimPush(source.push.scope, x.id)).toBeUndefined();
  }
});
it("a reused log event ID with changed content flags review without changing receipt evidence", async () => {
  const x = await fixture(),
    m = receipt(x);
  await applyPushFeedback(source, m);
  const n = JSON.parse(m.body);
  n.result.status = "FAILURE";
  expect(
    await applyPushFeedback(source, { ...m, body: JSON.stringify(n) }),
  ).toBe("held");
  expect((await state(x.id)).feedback_status).toBe("review");
  expect(
    (
      await one(
        pool,
        "select status from private.push_receipts where attempt_id=$1",
        [x.claim.claimToken],
      )
    ).status,
  ).toBe("SUCCESS");
});
it("unknown provider acceptance stays uncertain rather than matching only an endpoint and time", async () => {
  const x = await fixture(true);
  expect(await applyPushFeedback(source, receipt(x))).toBe("held");
  expect(await state(x.id)).toMatchObject({
    status: "ambiguous",
    feedback_status: null,
  });
});
it("holds wrong source, endpoint, token and publication time without changing the device or job", async () => {
  const x = await fixture();
  for (const change of [
    (n: any) => {
      n.sourceScope = "other";
    },
    (n: any) => {
      n.result.endpoint = n.result.endpoint.replace(
        "offline-feedback",
        "foreign",
      );
    },
    (n: any) => {
      n.result.tokenHash = "a".repeat(64);
    },
    (n: any) => {
      n.result.publishedAt = "2000-01-01T00:00:00.000Z";
    },
  ]) {
    const m = receipt(x, "FAILURE", true),
      n = JSON.parse(m.body);
    change(n);
    expect(
      await applyPushFeedback(source, { ...m, body: JSON.stringify(n) }),
    ).toBe("held");
  }
  expect(await state(x.id)).toMatchObject({
    status: "accepted",
    feedback_status: null,
  });
  expect((await deviceState(x.device.id)).enabled).toBe(true);
});
it("accepts multiple same-outcome records idempotently without multiple revocations", async () => {
  const x = await fixture();
  await applyPushFeedback(source, receipt(x, "FAILURE", true));
  await applyPushFeedback(source, receipt(x, "FAILURE", true));
  expect((await deviceState(x.device.id)).revision).toBe(x.device.revision + 1);
});
it("private receipt evidence cannot be updated and parent deletion cascades safely", async () => {
  const x = await fixture(),
    m = receipt(x);
  await applyPushFeedback(source, m);
  await expect(
    pool.query(
      "update private.push_receipts set status='FAILURE' where attempt_id=$1",
      [x.claim.claimToken],
    ),
  ).rejects.toThrow("immutable");
  await pool.query("delete from private.deliveries where id=$1", [x.parent]);
  expect(
    (
      await rows(
        pool,
        "select * from private.push_receipts where attempt_id=$1",
        [x.claim.claimToken],
      )
    ).length,
  ).toBe(0);
  expect(await applyPushFeedback(source, m)).toBe("held");
});
it("admin feedback projection exposes safe counts and no tokens or endpoints", async () => {
  const x = await fixture();
  await applyPushFeedback(source, receipt(x));
  const result = await readAdminQueue("deliveries", {
    filter: "feedback",
    q: x.parent,
  });
  expect(result.items[0]).toMatchObject({
    id: x.parent,
    push_service_accepted: 1,
  });
  const text = JSON.stringify(result);
  expect(text).not.toContain(x.input.token);
  expect(text).not.toContain(x.endpoint);
  expect(text).not.toContain(x.sid);
});
it("the actual restricted runtime role applies feedback, while public roles cannot read receipts", async () => {
  const x = await fixture(),
    m = receipt(x),
    path = ".local/push-feedback-runtime-input.json";
  fs.writeFileSync(path, JSON.stringify(m), { mode: 0o600 });
  try {
    const script =
      "import fs from 'node:fs';import {applyPushFeedback} from './apps/api/src/push-feedback.ts';import {pushFeedbackTestSource as source} from './tests/helpers/push-feedback.ts';import {pool,one} from './apps/api/src/db.ts';console.log((await one(pool,'select current_user role')).role,await applyPushFeedback(source,JSON.parse(fs.readFileSync('.local/push-feedback-runtime-input.json','utf8'))));await pool.end();";
    const env = { ...process.env };
    delete env.PITCHSIDE_DB_CONTEXT;
    delete env.DATABASE_URL;
    const output = execFileSync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      { env, encoding: "utf8" },
    );
    expect(output).toContain("pitchside_api applied");
  } finally {
    fs.unlinkSync(path);
  }
  const rights = await one(
    pool,
    "select has_table_privilege('anon','private.push_receipts','SELECT') anon_read,has_table_privilege('authenticated','private.push_receipts','SELECT') auth_read,has_table_privilege('pitchside_api','private.push_receipts','UPDATE') runtime_update,has_table_privilege('pitchside_api','private.push_feedback_holds','DELETE') runtime_delete",
  );
  expect(Object.values(rights)).toEqual([false, false, false, false]);
});

function broker(
  messages: { id: string; body: string }[] = [],
  o: {
    role?: string;
    policy?: string;
    account?: string;
    ackFail?: boolean;
    partial?: boolean;
    onAck?: () => Promise<void>;
  } = {},
) {
  const calls: { action: string; body: any }[] = [];
  const offline = {
    credentials: {
      accessKeyId: "OFFLINE_FEEDBACK",
      secretAccessKey: "synthetic-not-real",
    },
    requestHandler: {
      async handle(req: any) {
        const text = Buffer.from(req.body).toString(),
          query = new URLSearchParams(text),
          action =
            query.get("Action") ??
            String(req.headers["x-amz-target"]).split(".").at(-1)!;
        const body =
          action === "GetCallerIdentity"
            ? Object.fromEntries(query)
            : JSON.parse(text);
        calls.push({ action, body });
        if (action === "GetCallerIdentity") {
          const account = o.account ?? config.push.accountId;
          return {
            response: {
              statusCode: 200,
              headers: { "content-type": "text/xml" },
              body: Buffer.from(
                `<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><GetCallerIdentityResult><Arn>arn:aws:sts::${account}:assumed-role/${o.role ?? config.consumerRoleName}/offline</Arn><UserId>offline</UserId><Account>${account}</Account></GetCallerIdentityResult></GetCallerIdentityResponse>`,
              ),
            },
          };
        }
        let result: any = {};
        if (action === "GetQueueAttributes")
          result = {
            Attributes: {
              QueueArn: source.queueArn,
              Policy: o.policy ?? JSON.stringify(pushFeedbackPolicy(source)),
              SqsManagedSseEnabled: "true",
              VisibilityTimeout: "60",
              RedrivePolicy: JSON.stringify({
                deadLetterTargetArn: source.deadLetterArn,
                maxReceiveCount: 6,
              }),
            },
          };
        if (action === "ReceiveMessage")
          result = {
            Messages: messages.map((m) => ({
              MessageId: m.id,
              Body: m.body,
              MD5OfBody: createHash("md5").update(m.body).digest("hex"),
              ReceiptHandle: "receipt-" + m.id,
            })),
          };
        if (action === "SendMessageBatch")
          result = {
            Successful: body.Entries.slice(0, o.partial ? 0 : undefined).map(
              (e: any) => ({
                Id: e.Id,
                MessageId: randomUUID(),
                MD5OfMessageBody: createHash("md5")
                  .update(e.MessageBody)
                  .digest("hex"),
              }),
            ),
          };
        if (action === "DeleteMessage") {
          await o.onAck?.();
          if (o.ackFail) throw Error("upstream private failure");
        }
        return {
          response: {
            statusCode: 200,
            headers: { "content-type": "application/x-amz-json-1.0" },
            body: Buffer.from(JSON.stringify(result)),
          },
        };
      },
    },
  };
  const worker = createPushFeedbackWorker(config, offline),
    forwarder = createPushFeedbackForwarder(config, offline);
  workers.push(worker, forwarder);
  return { worker, forwarder, calls };
}
it("source verification blocks wrong roles/accounts/policies before consuming queue data", async () => {
  for (const options of [
    { role: "wrong" },
    { account: "999999999999" },
    { policy: "{}" },
  ]) {
    const { worker, calls } = broker([], options);
    await expect(worker.poll()).rejects.toThrow();
    expect(calls.some((c) => c.action === "ReceiveMessage")).toBe(false);
  }
});
it("forwarder uses the actual SDK to send redacted records and rejects partial batch acceptance", async () => {
  const raw = providerLog(),
    { forwarder, calls } = broker([], { role: config.forwarderRoleName });
  expect(await forwarder.forward(cloudwatchBatch([raw]))).toEqual({
    forwarded: 1,
  });
  const sent = calls.find((c) => c.action === "SendMessageBatch")!;
  expect(sent.body.QueueUrl).toBe(source.queueUrl);
  expect(JSON.stringify(sent.body)).not.toContain(raw.delivery.token);
  const partial = broker([], { role: config.forwarderRoleName, partial: true });
  await expect(
    partial.forwarder.forward(cloudwatchBatch([raw])),
  ).rejects.toThrow("forward incomplete");
});
it("consumer acknowledges only after a durable commit; lost acknowledgement replays as a duplicate", async () => {
  const x = await fixture(),
    m = receipt(x);
  let committed = false;
  const a = broker([m], {
    ackFail: true,
    onAck: async () => {
      committed = !!(await one(
        pool,
        "select 1 from private.push_receipts where attempt_id=$1",
        [x.claim.claimToken],
      ));
    },
  });
  expect(await a.worker.poll()).toMatchObject({
    applied: 1,
    acknowledged: 0,
    failed: 1,
  });
  expect(committed).toBe(true);
  expect(await broker([m]).worker.poll()).toMatchObject({
    duplicate: 1,
    acknowledged: 1,
    failed: 0,
  });
});
it("held messages stay unacknowledged and do not stop valid siblings", async () => {
  const x = await fixture(),
    m = receipt(x),
    unknown = receipt({ ...x, providerId: randomUUID() });
  const b = broker([unknown, m]);
  expect(await b.worker.poll()).toMatchObject({
    held: 1,
    applied: 1,
    acknowledged: 1,
  });
  expect(
    b.calls
      .filter((c) => c.action === "DeleteMessage")
      .map((c) => c.body.ReceiptHandle),
  ).toEqual(["receipt-" + m.id]);
});
it("local feedback cannot open the cloud network without an intercepted transport", () => {
  expect(() => createPushFeedbackWorker(config)).toThrow("intercepted");
});

it("a failed database transaction never acknowledges the queue message and can retry safely", async () => {
  const x = await fixture(),
    m = receipt(x),
    b = broker([m]);
  await pool.query(
    `create function private.qa_feedback_rollback() returns trigger language plpgsql as $$ begin raise exception 'synthetic commit failure'; end $$`,
  );
  try {
    // Deferred failure occurs at COMMIT, after the projection update has run.
    await pool.query(
      `create constraint trigger qa_feedback_rollback after insert on private.push_receipts deferrable initially deferred for each row execute function private.qa_feedback_rollback()`,
    );
    expect(await b.worker.poll()).toMatchObject({
      applied: 0,
      acknowledged: 0,
      failed: 1,
    });
    expect(b.calls.some((c) => c.action === "DeleteMessage")).toBe(false);
    expect((await state(x.id)).feedback_status).toBeNull();
    expect(
      await one(
        pool,
        "select 1 from private.push_receipts where attempt_id=$1",
        [x.claim.claimToken],
      ),
    ).toBeUndefined();
  } finally {
    await pool.query(
      "drop trigger if exists qa_feedback_rollback on private.push_receipts",
    );
    await pool.query("drop function private.qa_feedback_rollback()");
  }
  expect(await broker([m]).worker.poll()).toMatchObject({
    applied: 1,
    acknowledged: 1,
    failed: 0,
  });
});

it("concurrent contradictory receipts serialize into review without losing either observation", async () => {
  const x = await fixture();
  expect(
    (
      await Promise.all([
        applyPushFeedback(source, receipt(x)),
        applyPushFeedback(source, receipt(x, "FAILURE")),
      ])
    ).sort(),
  ).toEqual(["applied", "held"]);
  expect(await state(x.id)).toMatchObject({
    status: "ambiguous",
    feedback_status: "review",
  });
  expect(
    (
      await rows(
        pool,
        "select status from private.push_receipts where attempt_id=$1",
        [x.claim.claimToken],
      )
    )
      .map((x) => x.status)
      .sort(),
  ).toEqual(["FAILURE", "SUCCESS"]);
});

it("a parent removed while feedback waits leaves no orphan receipt or resurrection", async () => {
  const x = await fixture(),
    m = receipt(x),
    db = await pool.connect();
  let pending: Promise<unknown> | undefined;
  try {
    await db.query("begin");
    await db.query("delete from private.deliveries where id=$1", [x.parent]);
    pending = applyPushFeedback(source, m);
    await db.query("commit");
    expect(await pending).toBe("held");
    expect(await state(x.id)).toBeUndefined();
    expect(
      await one(
        pool,
        "select 1 from private.push_receipts where attempt_id=$1",
        [x.claim.claimToken],
      ),
    ).toBeUndefined();
  } finally {
    await db.query("rollback");
    db.release();
    await pending;
  }
});
