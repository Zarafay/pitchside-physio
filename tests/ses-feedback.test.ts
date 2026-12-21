import { offlineFeedbackQueue } from "./helpers/ses-feedback-queue.ts";
import { offlineEmailCapacityPolicy } from "./helpers/email-capacity-policy.ts";
import { providerProbeKey } from "../apps/api/src/provider-probe-health.ts";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { randomUUID, createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { parse } from "dotenv";
import pg from "pg";
import { buildAccountExport } from "../apps/api/src/account-export.ts";
const runtime = new pg.Pool({
  connectionString: parse(fs.readFileSync(".env.local")).DATABASE_URL,
});
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import {
  deliverClaimedEmail,
  claimNextEmail,
  recoverExpiredEmailClaims,
} from "../apps/api/src/events.ts";
import { EmailTransportError } from "../apps/api/src/email-transport.ts";
import { applySesFeedback } from "../apps/api/src/ses-feedback.ts";
import {
  feedbackSource,
  feedbackPolicy,
  matchesFeedbackPolicy,
} from "../apps/api/src/ses-feedback-source.ts";
import { createSesFeedbackWorker } from "../apps/api/src/ses-feedback-worker.ts";
import { readAdminQueue } from "../apps/api/src/admin-queues.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
const tag = randomUUID(),
  configuration = {
    region: "eu-west-1",
    accountId: "123456789012",
    configurationSet: `qa-${tag}`,
    topicName: `qa-${tag}`,
    queueName: `qa-${tag}`,
  },
  source = feedbackSource(configuration);
let f: RefundFixture;
const ds: string[] = [],
  workers: ReturnType<typeof createSesFeedbackWorker>[] = [];
const capacityPolicy = offlineEmailCapacityPolicy();
beforeAll(async () => {
  await capacityPolicy.setup();
  f = await createRefundFixture();
});
afterEach(async () => {
  await pool.query(
    "delete from private.email_suppressions where lower(email)=lower($1)",
    [f.people.requester.email],
  );
  await pool.query("update public.profiles set email=$2 where id=$1", [
    f.people.requester.id,
    f.people.requester.email,
  ]);
});
afterAll(async () => {
  workers.forEach((w) => w.close());
  await pool.query(
    "delete from private.email_feedback_holds where queue_arn=$1",
    [source.queueArn],
  );
  await cleanupRefundFixture(f, {
    resources: ds,
    providerProbeScopes: [source.scope],
  });
  await runtime.end();
  await capacityPolicy.cleanup();
  await pool.end();
});
async function fixture() {
  return transaction(async (db) => {
    const e = await one(
      db,
      "insert into private.outbox(event_type,resource_type,resource_id,recipient_ids,processed_at) values('preferences.changed','profile',$1,$2,now()) returning id",
      [f.people.requester.id, [f.people.requester.id]],
    );
    const n = await one(
      db,
      "insert into public.notifications(event_id,user_id,title,body,href,category) values($1,$2,$3,'Synthetic offline feedback','/profile','SECURITY') returning id",
      [e.id, f.people.requester.id, `SES feedback QA ${tag}`],
    );
    const d = await one(
      db,
      "insert into private.deliveries(notification_id,user_id,channel,status,attempts,claim_token,claimed_at,lease_expires_at) values($1,$2,'email','sending',1,gen_random_uuid(),now(),now()+interval '60 seconds') returning id,attempts,claim_token",
      [n.id, f.people.requester.id],
    );
    ds.push(d.id);
    return d;
  });
}
const state = (id: string) =>
  one(pool, "select * from private.deliveries where id=$1", [id]);
const attempt = (id: string) =>
  one(pool, "select * from private.email_provider_attempts where id=$1", [id]);
async function send(d: any, run?: () => Promise<{ messageId: string }>) {
  const messageId = `ses-${randomUUID()}`;
  await deliverClaimedEmail(d, {
    kind: "ses",
    scope: source.scope,
    prepare: async () => {},
    send: run ?? (async () => ({ messageId })),
  });
  return messageId;
}
async function ambiguous() {
  const d = await fixture();
  await send(d, async () => {
    throw new EmailTransportError("ambiguous");
  });
  return d;
}
function receipt(
  d: any,
  type = "Delivery",
  providerId = `ses-${randomUUID()}`,
  modify?: (e: any) => void,
) {
  const now = new Date().toISOString(),
    e: any = {
      eventType: type,
      mail: {
        timestamp: now,
        messageId: providerId,
        source: "support@example.test",
        sourceArn: source.identityArn,
        sendingAccountId: source.accountId,
        destination: [f.people.requester.email],
        tags: {
          pitchside_delivery: [d.id],
          pitchside_attempt: [d.claim_token],
          "ses:configuration-set": [source.configurationSet],
        },
      },
    };
  if (type === "Delivery")
    e.delivery = { timestamp: now, recipients: [f.people.requester.email] };
  if (type === "Bounce")
    e.bounce = {
      timestamp: now,
      bounceType: "Permanent",
      bouncedRecipients: [{ emailAddress: f.people.requester.email }],
    };
  if (type === "Complaint")
    e.complaint = {
      timestamp: now,
      complainedRecipients: [{ emailAddress: f.people.requester.email }],
    };
  if (type === "DeliveryDelay")
    e.deliveryDelay = {
      timestamp: now,
      delayedRecipients: [{ emailAddress: f.people.requester.email }],
    };
  modify?.(e);
  return {
    id: randomUUID(),
    body: JSON.stringify({
      Type: "Notification",
      MessageId: randomUUID(),
      TopicArn: source.topicArn,
      Message: JSON.stringify(e),
    }),
  };
}
const apply = (m: { id: string; body: string }) => applySesFeedback(source, m);
function queue(messages: any[], change: any = {}) {
  const q = offlineFeedbackQueue(source, messages, change);
  workers.push(q.worker);
  return q;
}

it("journals the immutable attempt atomically before send and binds its accepted provider ID once", async () => {
  const d = await fixture(),
    id = `ses-${randomUUID()}`;
  await send(d, async () => {
    expect(await attempt(d.claim_token)).toMatchObject({
      delivery_id: d.id,
      provider_scope: source.scope,
      recipient: f.people.requester.email,
      provider_id: null,
    });
    return { messageId: id };
  });
  expect(await attempt(d.claim_token)).toMatchObject({ provider_id: id });
  await expect(
    pool.query(
      "update private.email_provider_attempts set recipient='wrong@example.test' where id=$1",
      [d.claim_token],
    ),
  ).rejects.toThrow("immutable");
  await expect(
    pool.query(
      "update private.email_provider_attempts set provider_id='wrong' where id=$1",
      [d.claim_token],
    ),
  ).rejects.toThrow("immutable");
});
it("recovers lost-response acceptance with actual SDK queue processing and acknowledges only committed delivery evidence", async () => {
  const d = await ambiguous(),
    m = receipt(d),
    q = queue([m], {
      beforeDelete: async () => {
        expect((await state(d.id)).email_feedback_status).toBe("delivered");
      },
    });
  expect(await q.worker.poll()).toEqual({
    applied: 1,
    duplicate: 0,
    held: 0,
    acknowledged: 1,
    failed: 0,
  });
  expect(q.calls).toEqual([
    "identity",
    "GetQueueAttributes",
    "topic",
    "ReceiveMessage",
    "DeleteMessage",
  ]);
  expect(await state(d.id)).toMatchObject({
    status: "accepted",
    email_feedback_status: "delivered",
    claim_token: null,
    capture_id: null,
  });
  expect(await claimNextEmail(d.id, "ses")).toBeNull();
});
it("retains committed receipts after delete failure and safely acknowledges their redelivery", async () => {
  const d = await ambiguous(),
    m = receipt(d),
    q = queue([m], { failDelete: true });
  expect(await q.worker.poll()).toMatchObject({
    applied: 1,
    acknowledged: 0,
    failed: 1,
  });
  q.change.failDelete = false;
  expect(await q.worker.poll()).toMatchObject({
    duplicate: 1,
    acknowledged: 1,
  });
  expect(
    (
      await one(
        pool,
        "select count(*)::int n from private.email_provider_receipts where attempt_id=$1",
        [d.claim_token],
      )
    ).n,
  ).toBe(1);
});
it("accepts feedback before the send response without a later transport failure overwriting it", async () => {
  const d = await fixture();
  await send(d, async () => {
    expect(await apply(receipt(d))).toBe("applied");
    throw new EmailTransportError("ambiguous");
  });
  expect(await state(d.id)).toMatchObject({
    status: "accepted",
    email_feedback_status: "delivered",
    error: null,
  });
});
it("recovers a lease-expired attempt from provider evidence without re-sending", async () => {
  const d = await fixture();
  const id = await send(d, async () => {
    await pool.query(
      "update private.deliveries set lease_expires_at=now()-interval '1 second' where id=$1",
      [d.id],
    );
    await recoverExpiredEmailClaims();
    throw new EmailTransportError("ambiguous");
  });
  expect((await state(d.id)).status).toBe("ambiguous");
  expect(await apply(receipt(d, "Delivery", id))).toBe("applied");
  expect((await state(d.id)).status).toBe("accepted");
});
it("keeps old-attempt receipts separate from a newer send and suppresses only the original email address", async () => {
  const old = await fixture();
  await send(old, async () => {
    throw new EmailTransportError("retryable");
  });
  await pool.query(
    "update private.deliveries set next_attempt_at=now() where id=$1",
    [old.id],
  );
  const newer = await claimNextEmail(old.id, "ses");
  const newAddress = `new-${tag}@example.test`;
  await pool.query("update public.profiles set email=$2 where id=$1", [
    f.people.requester.id,
    newAddress,
  ]);
  const newerId = await send(newer!);
  expect(await apply(receipt(old, "Bounce"))).toBe("applied");
  expect(await state(old.id)).toMatchObject({
    status: "accepted",
    provider_id: newerId,
    email_attempt_token: newer!.claim_token,
    email_feedback_status: null,
  });
  expect(
    await one(
      pool,
      "select reason from private.email_suppressions where email=$1",
      [f.people.requester.email],
    ),
  ).toMatchObject({ reason: "ses_hard_bounce" });
  expect(
    await one(
      pool,
      "select reason from private.email_suppressions where email=$1",
      [newAddress],
    ),
  ).toBeUndefined();
});
it("does not clear complaint or hard-bounce suppression when delivery events arrive out of order", async () => {
  const d = await ambiguous(),
    id = `ses-${randomUUID()}`;
  await apply(receipt(d, "Bounce", id));
  await apply(receipt(d, "Complaint", id));
  await apply(receipt(d, "Delivery", id));
  expect((await state(d.id)).email_feedback_status).toBe("complained");
  expect(
    (
      await one(
        pool,
        "select reason from private.email_suppressions where email=$1",
        [f.people.requester.email],
      )
    ).reason,
  ).toBe("ses_complaint");
  const blocked = await fixture(),
    call = vi.fn(async () => ({ messageId: "must-not-send" }));
  await send(blocked, call);
  expect(call).not.toHaveBeenCalled();
  expect((await state(blocked.id)).status).toBe("suppressed");
});
it("preserves existing suppression reasons and does not globally suppress transient bounces", async () => {
  const d = await ambiguous();
  await apply(
    receipt(d, "Bounce", undefined, (e) => (e.bounce.bounceType = "Transient")),
  );
  expect(
    await one(pool, "select * from private.email_suppressions where email=$1", [
      f.people.requester.email,
    ]),
  ).toBeUndefined();
  const other = await ambiguous();
  await pool.query(
    "insert into private.email_suppressions(email,reason) values($1,'operator_hold')",
    [f.people.requester.email],
  );
  await apply(receipt(other, "Complaint"));
  expect(
    (
      await one(
        pool,
        "select reason from private.email_suppressions where email=$1",
        [f.people.requester.email],
      )
    ).reason,
  ).toBe("operator_hold");
});
it("deduplicates concurrent receipts and holds conflicting reuse without replacing the original journal", async () => {
  const d = await ambiguous(),
    m = receipt(d);
  expect((await Promise.all([apply(m), apply(m)])).sort()).toEqual([
    "applied",
    "duplicate",
  ]);
  const outer = JSON.parse(m.body),
    body = JSON.parse(outer.Message);
  body.eventType = "Send";
  outer.Message = JSON.stringify(body);
  expect(await apply({ ...m, body: JSON.stringify(outer) })).toBe("held");
  expect((await state(d.id)).email_feedback_status).toBe("review");
  expect(
    (
      await one(
        pool,
        "select count(*)::int n from private.email_provider_receipts where attempt_id=$1",
        [d.claim_token],
      )
    ).n,
  ).toBe(1);
});
it("holds provider ID contradictions and cross-attempt reuse instead of reassigning accepted mail", async () => {
  const d = await fixture(),
    id = await send(d);
  expect(await apply(receipt(d, "Delivery", "different-provider-id"))).toBe(
    "held",
  );
  expect((await state(d.id)).email_feedback_status).toBe("review");
  const second = await fixture();
  await send(second, async () => ({ messageId: id }));
  expect((await state(second.id)).email_feedback_status).toBe("review");
  expect((await attempt(second.claim_token)).provider_id).toBeNull();
});
it("rejects wrong sender, account, configuration, recipient, tags and unknown attempts", async () => {
  const d = await ambiguous();
  for (const edit of [
    (e: any) => (e.mail.source = "other@example.test"),
    (e: any) => (e.mail.sourceArn = "arn:foreign"),
    (e: any) => (e.mail.sendingAccountId = "999999999999"),
    (e: any) => (e.mail.tags["ses:configuration-set"] = ["foreign"]),
    (e: any) => (e.mail.destination = ["other@example.test"]),
    (e: any) => (e.mail.tags.pitchside_delivery = [randomUUID()]),
    (e: any) => (e.mail.tags.pitchside_attempt = [randomUUID()]),
    (e: any) => e.mail.destination.push("extra@example.test"),
  ])
    expect(await apply(receipt(d, "Delivery", undefined, edit))).toBe("held");
  expect((await state(d.id)).status).toBe("ambiguous");
  expect(
    (
      await one(
        pool,
        "select count(*)::int n from private.email_provider_receipts where attempt_id=$1",
        [d.claim_token],
      )
    ).n,
  ).toBe(0);
});
it("rejects out-of-window timestamps and never persists raw diagnostics or headers", async () => {
  const d = await ambiguous();
  for (const time of ["2000-01-01T00:00:00Z", "2099-01-01T00:00:00Z"])
    expect(
      await apply(
        receipt(d, "Delivery", undefined, (e) => (e.mail.timestamp = time)),
      ),
    ).toBe("held");
  const m = receipt(d, "Delivery", undefined, (e) => {
    e.mail.headers = [{ name: "private", value: "PRIVATE_BODY_SECRET" }];
    e.delivery.smtpResponse = "PRIVATE_BODY_SECRET";
  });
  expect(await apply(m)).toBe("applied");
  expect(
    JSON.stringify(
      await rows(
        pool,
        "select * from private.email_provider_receipts where attempt_id=$1",
        [d.claim_token],
      ),
    ),
  ).not.toContain("PRIVATE");
});
it("retains malformed, unsupported and foreign envelopes without acknowledging them, while the next valid message progresses", async () => {
  const d = await ambiguous(),
    good = receipt(d),
    foreign = JSON.parse(good.body);
  foreign.TopicArn = "arn:foreign";
  const invalid = [
    { id: randomUUID(), body: "PRIVATE_INVALID_BODY" },
    { id: randomUUID(), body: JSON.stringify(foreign) },
    receipt(d, "Open"),
    { id: randomUUID(), body: "X".repeat(262145) },
  ];
  const q = queue([...invalid, good]);
  expect(await q.worker.poll()).toMatchObject({
    held: 4,
    applied: 1,
    acknowledged: 1,
    failed: 0,
  });
  expect(q.acks).toEqual([`handle-${good.id}`]);
  expect(
    JSON.stringify(
      await rows(
        pool,
        "select * from private.email_feedback_holds where queue_arn=$1",
        [source.queueArn],
      ),
    ),
  ).not.toContain("PRIVATE_INVALID_BODY");
});
it("checks account, exact queue/topic source policies, encryption and redrive before reading any message", async () => {
  const qp = feedbackPolicy(
    "sqs:SendMessage",
    source.queueArn,
    "sns.amazonaws.com",
    source.topicArn,
    source.accountId,
  );
  qp.Statement = qp.Statement.slice(0, 1);
  for (const change of [
    { account: "999999999999" },
    { queue: { QueueArn: "arn:wrong" } },
    { queue: { SqsManagedSseEnabled: "false" } },
    { queue: { Policy: JSON.stringify(qp) } },
    { queue: { RedrivePolicy: "{}" } },
    { topic: { Owner: "999999999999" } },
    { topic: { Policy: "{}" } },
  ]) {
    const q = queue([], change);
    await expect(q.worker.poll()).rejects.toThrow();
    expect(q.calls).not.toContain("ReceiveMessage");
  }
  expect(() => createSesFeedbackWorker(configuration)).toThrow("intercepted");
  const valid = feedbackPolicy(
    "sns:Publish",
    source.topicArn,
    "ses.amazonaws.com",
    source.configurationArn,
    source.accountId,
  );
  const reorder = JSON.parse(
    JSON.stringify(valid, (_k, v) =>
      v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v).reverse())
        : v,
    ),
  );
  expect(matchesFeedbackPolicy(JSON.stringify(reorder), valid)).toBe(true);
});
it("rolls back journal, provider binding and suppression if receipt persistence fails", async () => {
  const d = await ambiguous(),
    m = receipt(d, "Complaint"),
    fn = `qa_feedback_${randomUUID().replaceAll("-", "")}`;
  await pool.query(
    `create function private.${fn}() returns trigger language plpgsql as $$begin if new.attempt_id='${d.claim_token}'::uuid then raise exception 'synthetic receipt failure'; end if; return new; end$$;create trigger ${fn} before insert on private.email_provider_receipts for each row execute function private.${fn}()`,
  );
  try {
    await expect(apply(m)).rejects.toThrow("synthetic");
    expect((await attempt(d.claim_token)).provider_id).toBeNull();
    expect((await state(d.id)).status).toBe("ambiguous");
    expect(
      await one(
        pool,
        "select * from private.email_suppressions where email=$1",
        [f.people.requester.email],
      ),
    ).toBeUndefined();
  } finally {
    await pool.query(
      `drop trigger ${fn} on private.email_provider_receipts;drop function private.${fn}()`,
    );
  }
  expect(await apply(m)).toBe("applied");
});
it("exposes provider feedback in the MFA-admin queue and keeps it private from other roles", async () => {
  const d = await ambiguous();
  await apply(receipt(d, "Bounce"));
  const page = await readAdminQueue("deliveries", {
    filter: "feedback",
    q: d.id,
  });
  expect(JSON.stringify(page)).toContain("bounced");
  expect(JSON.stringify(page)).not.toContain(f.people.requester.email);
  expect(JSON.stringify(page)).not.toContain(source.scope);
  for (const actor of [
    undefined,
    f.people.requester,
    f.people.practitioner,
    f.people.password,
  ]) {
    const res = await fetch(
      `http://localhost:4100/api/v1/admin/queues/deliveries?filter=feedback&q=${d.id}`,
      { headers: actor ? { authorization: `Bearer ${actor.token}` } : {} },
    );
    expect([401, 403]).toContain(res.status);
  }
});
it("denies client reads and runtime edits while applying receipts with the real restricted runtime role", async () => {
  const d = await ambiguous(),
    m = receipt(d, "Complaint");
  const script = `import fs from 'node:fs';import {pool} from './apps/api/src/db.ts';import {feedbackSource} from './apps/api/src/ses-feedback-source.ts';import {applySesFeedback} from './apps/api/src/ses-feedback.ts';(async()=>{const x=JSON.parse(fs.readFileSync(0,'utf8'));console.log(await applySesFeedback(feedbackSource(x.configuration),x.message));await pool.end()})()`;
  expect(
    execFileSync(process.execPath, ["--import", "tsx", "-e", script], {
      env: {
        ...process.env,
        ...parse(fs.readFileSync(".env.local")),
        PITCHSIDE_DB_CONTEXT: "",
      },
      input: JSON.stringify({ configuration, message: m }),
      encoding: "utf8",
    }).trim(),
  ).toBe("applied");
  expect(
    (
      await runtime.query(
        "select id from private.email_provider_attempts where id=$1",
        [d.claim_token],
      )
    ).rows[0].id,
  ).toBe(d.claim_token);
  await expect(
    runtime.query(
      "update private.email_provider_receipts set digest=repeat('0',64)",
    ),
  ).rejects.toMatchObject({ code: "42501" });
  expect(
    (
      await one(
        pool,
        "select has_table_privilege('authenticated','private.email_provider_receipts','select') allowed",
      )
    ).allowed,
  ).toBe(false);
});
it("includes only the owner's delivery history in exports and cascades it with notification removal", async () => {
  const d = await ambiguous();
  await apply(receipt(d));
  const own = JSON.parse(
      (await buildAccountExport(pool, f.people.requester.id)).payload,
    ),
    other = JSON.parse(
      (await buildAccountExport(pool, f.people.admin.id)).payload,
    );
  expect(
    own.sections.email_delivery_attempts.some(
      (a: any) => a.id === d.claim_token,
    ),
  ).toBe(true);
  expect(
    own.sections.email_delivery_receipts.some(
      (r: any) => r.attempt_id === d.claim_token,
    ),
  ).toBe(true);
  expect(other.sections.email_delivery_attempts).toEqual([]);
  expect(other.sections.email_delivery_receipts).toEqual([]);
  expect(JSON.stringify(own)).not.toContain(source.topicArn);
  expect(JSON.stringify(own)).not.toContain(source.scope);
  const db = await pool.connect();
  try {
    await db.query("begin");
    await db.query("delete from private.deliveries where id=$1", [d.id]);
    expect(
      (
        await one(
          db,
          "select count(*)::int n from private.email_provider_attempts where delivery_id=$1",
          [d.id],
        )
      ).n,
    ).toBe(0);
    expect(
      (
        await one(
          db,
          "select count(*)::int n from private.email_provider_receipts where attempt_id=$1",
          [d.claim_token],
        )
      ).n,
    ).toBe(0);
  } finally {
    await db.query("rollback");
    db.release();
  }
});

it("keeps delivery ahead of later delay/send facts and reports rejection without automatic resend", async () => {
  const d = await ambiguous(),
    id = `ses-${randomUUID()}`;
  for (const type of [
    "Send",
    "DeliveryDelay",
    "Delivery",
    "Send",
    "DeliveryDelay",
  ])
    await apply(receipt(d, type, id));
  expect((await state(d.id)).email_feedback_status).toBe("delivered");
  for (const type of ["Reject", "Rendering Failure"]) {
    const rejected = await ambiguous();
    expect(await apply(receipt(rejected, type))).toBe("applied");
    expect((await state(rejected.id)).email_feedback_status).toBe("rejected");
    expect(await claimNextEmail(rejected.id, "ses")).toBeNull();
  }
});

const operationIncident = (operation: "receive" | "acknowledge") =>
  one(
    pool,
    "select * from private.operational_incidents where kind='ops.provider_outage' and source_key=$1",
    [
      providerProbeKey({
        family: "ses-feedback",
        scope: source.scope,
        role: "consumer",
        operation,
      }),
    ],
  );
it("records SES-feedback receive outage and recovers only after receive succeeds", async () => {
  const q = queue([], { failProviderOperation: "ReceiveMessage" });
  for (let n = 0; n < 3; n++)
    await expect(q.worker.poll()).rejects.toThrow("PRIVATE");
  expect((await operationIncident("receive")).status).toBe("open");
  q.change.failProviderOperation = "";
  await q.worker.poll();
  expect((await operationIncident("receive")).status).toBe("recovered");
});
it("keeps feedback acknowledgements pending during outage without duplicating applied receipts", async () => {
  const d = await ambiguous(),
    m = receipt(d),
    q = queue([m], { failProviderOperation: "DeleteMessage" });
  for (let n = 0; n < 3; n++) expect((await q.worker.poll()).failed).toBe(1);
  expect((await operationIncident("acknowledge")).status).toBe("open");
  expect(
    await rows(
      pool,
      "select * from private.email_provider_receipts where attempt_id=$1",
      [d.claim_token],
    ),
  ).toHaveLength(1);
  q.change.failProviderOperation = "";
  expect((await q.worker.poll()).acknowledged).toBe(1);
  expect((await operationIncident("acknowledge")).status).toBe("recovered");
  expect(
    await rows(
      pool,
      "select * from private.email_provider_receipts where attempt_id=$1",
      [d.claim_token],
    ),
  ).toHaveLength(1);
});
