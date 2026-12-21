import { afterAll, beforeAll, it, expect } from "vitest";
import { randomUUID, createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { parse } from "dotenv";
import pg from "pg";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { readAdminQueue } from "../apps/api/src/admin-queues.ts";
import { processEvents } from "../apps/api/src/events.ts";
import {
  claimOutboxPublication,
  startOutboxPublication,
  finishOutboxPublication,
  consumeOutboxPublication,
  publicationBody,
} from "../apps/api/src/outbox-queue.ts";
import {
  outboxQueueSource,
  outboxQueuePolicy,
} from "../apps/api/src/outbox-queue-source.ts";
import { createOutboxSqs } from "../apps/api/src/outbox-sqs.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
const tag = randomUUID(),
  configuration = {
    region: "eu-west-1",
    accountId: "123456789012",
    queueName: `qa-${tag}`,
    publisherRole: "pitchside-relay",
    consumerRole: "pitchside-planner",
  },
  source = outboxQueueSource(configuration);
let f: RefundFixture;
const events: string[] = [],
  clients: ReturnType<typeof createOutboxSqs>[] = [];
beforeAll(async () => {
  f = await createRefundFixture();
});
afterAll(async () => {
  clients.forEach((c) => c.close());
  await pool.query(
    "delete from private.audit where resource_id=any($1::uuid[])",
    [events],
  );
  await cleanupRefundFixture(f, {
    resources: events,
    providerProbeScopes: [source.scope],
  });
  await pool.end();
});
async function fixture(type = "preferences.changed") {
  const e = await one(
    pool,
    "insert into private.outbox(event_type,resource_type,resource_id,recipient_ids,metadata,queue_scope) values($1,'profile',$2,$3,$4,$5) returning *",
    [
      type,
      f.people.requester.id,
      [f.people.requester.id],
      { private_fixture: "NEVER_IN_QUEUE" },
      source.scope,
    ],
  );
  events.push(e.id);
  return e;
}
const state = (id: string) =>
  one(pool, "select * from private.outbox where id=$1", [id]);
const pubs = (id: string) =>
  rows(
    pool,
    "select * from private.outbox_publications where event_id=$1 order by created_at",
    [id],
  );
const notices = (id: string) =>
  rows(pool, "select * from public.notifications where event_id=$1", [id]);
async function claim(e: any) {
  const c = await claimOutboxPublication(source, e.id);
  expect(c).not.toBeNull();
  return c!;
}
function queue(change: any = {}) {
  const messages: any[] = [],
    calls: any[] = [],
    acks: string[] = [];
  const json = (value: any) => ({
    response: {
      statusCode: 200,
      headers: { "content-type": "application/x-amz-json-1.0" },
      body: Buffer.from(JSON.stringify(value)),
    },
  });
  const md5 = (x: string) => createHash("md5").update(x).digest("hex");
  const client = (role: "publisher" | "consumer") => {
    const c = createOutboxSqs(configuration, role, {
      credentials: { accessKeyId: "offline", secretAccessKey: "offline" },
      requestHandler: {
        handle: async (req: any) => {
          const body =
            typeof req.body === "string"
              ? req.body
              : new TextDecoder().decode(req.body);
          if (req.hostname.startsWith("sts.")) {
            const name =
              change.role ??
              (role === "publisher"
                ? configuration.publisherRole
                : configuration.consumerRole);
            return {
              response: {
                statusCode: 200,
                headers: { "content-type": "text/xml" },
                body: Buffer.from(
                  `<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><GetCallerIdentityResult><Account>${change.account ?? source.accountId}</Account><Arn>arn:aws:sts::${source.accountId}:assumed-role/${name}/offline</Arn><UserId>offline</UserId></GetCallerIdentityResult></GetCallerIdentityResponse>`,
                ),
              },
            };
          }
          const op = req.headers["x-amz-target"]?.split(".").at(-1),
            v = JSON.parse(body);
          calls.push({ op, v });
          expect(v.QueueUrl).toBe(source.queueUrl);
          if (op === "GetQueueAttributes")
            return json({
              Attributes: {
                QueueArn: source.queueArn,
                Policy: JSON.stringify(outboxQueuePolicy(source)),
                SqsManagedSseEnabled: "true",
                RedrivePolicy: JSON.stringify({
                  deadLetterTargetArn: source.deadLetterArn,
                  maxReceiveCount: "6",
                }),
                VisibilityTimeout: "120",
                ...change.attributes,
              },
            });
          if (op === "SendMessage") {
            const m = {
              MessageId: randomUUID(),
              Body: v.MessageBody,
              ReceiptHandle: randomUUID(),
              MD5OfBody: md5(v.MessageBody),
            };
            if (!change.rejectSend) messages.push(m);
            await change.onSend?.(m);
            if (change.loseResponse || change.rejectSend)
              throw Error("PRIVATE_PROVIDER_FAILURE");
            return json({
              MessageId: m.MessageId,
              MD5OfMessageBody: m.MD5OfBody,
            });
          }
          if (op === "ReceiveMessage") {
            expect(v.MaxNumberOfMessages).toBe(1);
            return json({ Messages: messages.slice(0, 1) });
          }
          if (op === "DeleteMessage") {
            await change.onDelete?.(v.ReceiptHandle);
            if (change.failDelete) throw Error("PRIVATE_DELETE_FAILURE");
            acks.push(v.ReceiptHandle);
            const i = messages.findIndex(
              (m) => m.ReceiptHandle === v.ReceiptHandle,
            );
            if (i >= 0) messages.splice(i, 1);
            return json({});
          }
          if (op === "ChangeMessageVisibility") {
            expect(v.VisibilityTimeout).toBe(60);
            return json({});
          }
          throw Error("Unexpected SDK operation");
        },
      },
    });
    clients.push(c);
    return c;
  };
  return {
    publisher: client("publisher"),
    consumer: client("consumer"),
    messages,
    calls,
    acks,
    change,
  };
}
it("publishes a minimal committed pointer and commits one inbox/email intent before queue acknowledgement", async () => {
  const e = await fixture(),
    q = queue({
      onDelete: async () => {
        expect((await state(e.id)).processed_at).not.toBeNull();
        expect(await notices(e.id)).toHaveLength(1);
      },
    });
  expect(await q.publisher.publishNext(e.id)).toBe("published");
  const body = q.messages[0].Body;
  expect(Object.keys(JSON.parse(body)).sort()).toEqual([
    "eventId",
    "kind",
    "publicationId",
  ]);
  expect(body).not.toContain("NEVER_IN_QUEUE");
  expect(body).not.toContain(f.people.requester.id);
  expect(body).not.toContain(f.people.requester.email);
  expect(await q.consumer.poll()).toMatchObject({
    outcome: "applied",
    acknowledged: 1,
    failed: 0,
  });
  expect(await notices(e.id)).toHaveLength(1);
  expect((await pubs(e.id))[0].status).toBe("consumed");
  const n = (await notices(e.id))[0];
  expect(
    await rows(
      pool,
      "select * from private.deliveries where notification_id=$1 and channel='email'",
      [n.id],
    ),
  ).toHaveLength(1);
});
it("does not publish an uncommitted or rolled-back domain event", async () => {
  const db = await pool.connect();
  let id: string;
  try {
    await db.query("begin");
    id = (
      await one(
        db,
        "insert into private.outbox(event_type,resource_type,recipient_ids,queue_scope) values('preferences.changed','profile',$1,$2) returning id",
        [[f.people.requester.id], source.scope],
      )
    ).id;
    expect(await claimOutboxPublication(source, id)).toBeNull();
    await db.query("rollback");
  } finally {
    db.release();
  }
  expect(await claimOutboxPublication(source, id!)).toBeNull();
  expect(await pubs(id!)).toHaveLength(0);
});
it("keeps queue-bound events out of the local poller and rejects switching queue identity", async () => {
  const e = await fixture();
  await processEvents();
  expect((await state(e.id)).processed_at).toBeNull();
  expect(
    await claimOutboxPublication(
      outboxQueueSource({ ...configuration, queueName: "different" }),
      e.id,
    ),
  ).toBeNull();
  await expect(
    pool.query("update private.outbox set queue_scope=null where id=$1", [
      e.id,
    ]),
  ).rejects.toThrow("cannot change");
  const c = await claim(e);
  await expect(
    pool.query(
      "update private.outbox_publications set event_id=$2 where id=$1",
      [c.id, randomUUID()],
    ),
  ).rejects.toThrow("cannot change");
});
it("serializes competing publishers, fences a duplicate start and recovers an expired claim", async () => {
  const e = await fixture(),
    cs = await Promise.all([
      claimOutboxPublication(source, e.id),
      claimOutboxPublication(source, e.id),
    ]),
    c = cs.find(Boolean)!;
  expect(cs.filter(Boolean)).toHaveLength(1);
  expect(await startOutboxPublication(source, c)).toBe(true);
  expect(await startOutboxPublication(source, c)).toBe(false);
  await pool.query(
    "update private.outbox_publications set lease_expires_at=clock_timestamp()-interval '1 second' where id=$1",
    [c.id],
  );
  const next = await claim(e);
  expect(next.claim_token).not.toBe(c.claim_token);
  expect(await finishOutboxPublication(source, c, "old-response")).toBe(false);
  expect(await startOutboxPublication(source, next)).toBe(true);
  expect(await consumeOutboxPublication(source, publicationBody(c))).toBe(
    "applied",
  );
  expect(await finishOutboxPublication(source, next, "late-response")).toBe(
    false,
  );
});
it("recovers a lost publish response through consumer evidence without duplicate fanout", async () => {
  const e = await fixture(),
    q = queue({ loseResponse: true });
  expect(await q.publisher.publishNext(e.id)).toBe("retry_or_held");
  expect((await pubs(e.id))[0].status).toBe("pending");
  const body = q.messages[0].Body;
  expect(await q.consumer.poll()).toMatchObject({
    acknowledged: 1,
    outcome: "applied",
  });
  expect(await consumeOutboxPublication(source, body)).toBe("duplicate");
  expect(await q.publisher.publishNext(e.id)).toBe("idle");
  expect(await notices(e.id)).toHaveLength(1);
});
it("republishes safely after a lost response and handles both queue copies once", async () => {
  const e = await fixture(),
    q = queue({ loseResponse: true });
  await q.publisher.publishNext(e.id);
  await pool.query(
    "update private.outbox_publications set next_attempt_at=clock_timestamp() where event_id=$1",
    [e.id],
  );
  q.change.loseResponse = false;
  expect(await q.publisher.publishNext(e.id)).toBe("published");
  expect(q.messages).toHaveLength(2);
  expect(await q.consumer.poll()).toMatchObject({
    outcome: "applied",
    acknowledged: 1,
  });
  expect(await q.consumer.poll()).toMatchObject({
    outcome: "duplicate",
    acknowledged: 1,
  });
  expect(await notices(e.id)).toHaveLength(1);
});
it("does not overwrite consumption that commits before the publisher response", async () => {
  const e = await fixture(),
    q = queue({
      onSend: async (m: any) => {
        expect(await consumeOutboxPublication(source, m.Body)).toBe("applied");
      },
    });
  expect(await q.publisher.publishNext(e.id)).toBe("stale");
  expect((await pubs(e.id))[0].status).toBe("consumed");
  expect(await q.consumer.poll()).toMatchObject({
    outcome: "duplicate",
    acknowledged: 1,
  });
});
it("retains a committed fanout across acknowledgement failure and acknowledges redelivery", async () => {
  const e = await fixture(),
    q = queue({ failDelete: true });
  await q.publisher.publishNext(e.id);
  expect(await q.consumer.poll()).toMatchObject({
    outcome: "applied",
    failed: 1,
    acknowledged: 0,
  });
  q.change.failDelete = false;
  expect(await q.consumer.poll()).toMatchObject({
    outcome: "duplicate",
    acknowledged: 1,
  });
  expect(await notices(e.id)).toHaveLength(1);
});
it("leaves a locked or not-yet-due event unacknowledged and allows another worker to finish it", async () => {
  const e = await fixture(),
    q = queue();
  await q.publisher.publishNext(e.id);
  const db = await pool.connect();
  try {
    await db.query("begin");
    await db.query("select id from private.outbox where id=$1 for update", [
      e.id,
    ]);
    expect(await q.consumer.poll()).toMatchObject({
      outcome: "busy",
      acknowledged: 0,
    });
  } finally {
    await db.query("rollback");
    db.release();
  }
  await pool.query(
    "update private.outbox set next_attempt_at=clock_timestamp()+interval '1 hour' where id=$1",
    [e.id],
  );
  expect(await q.consumer.poll()).toMatchObject({
    outcome: "deferred",
    acknowledged: 0,
  });
  await pool.query(
    "update private.outbox set next_attempt_at=clock_timestamp() where id=$1",
    [e.id],
  );
  expect(await q.consumer.poll()).toMatchObject({
    outcome: "applied",
    acknowledged: 1,
  });
});
it("rechecks current account eligibility at queue consumption", async () => {
  const e = await fixture(),
    q = queue();
  await q.publisher.publishNext(e.id);
  await pool.query(
    "update public.profiles set account_state='closing' where id=$1",
    [f.people.requester.id],
  );
  try {
    expect(await q.consumer.poll()).toMatchObject({
      outcome: "applied",
      acknowledged: 1,
    });
    expect(await notices(e.id)).toHaveLength(0);
  } finally {
    await pool.query(
      "update public.profiles set account_state='active' where id=$1",
      [f.people.requester.id],
    );
  }
});
it("persists fanout backoff before acknowledging and creates a new publication for the next attempt", async () => {
  const e = await fixture("qa.unknown"),
    q = queue();
  await q.publisher.publishNext(e.id);
  expect(await q.consumer.poll()).toMatchObject({
    outcome: "applied",
    acknowledged: 1,
  });
  expect(await state(e.id)).toMatchObject({
    attempts: 1,
    error: "UNKNOWN_EVENT",
    processed_at: null,
  });
  expect(await q.publisher.publishNext(e.id)).toBe("idle");
  await pool.query(
    "update private.outbox set event_type='preferences.changed',next_attempt_at=clock_timestamp() where id=$1",
    [e.id],
  );
  await q.publisher.publishNext(e.id);
  expect(await pubs(e.id)).toHaveLength(2);
  expect(await q.consumer.poll()).toMatchObject({
    outcome: "applied",
    acknowledged: 1,
  });
  expect(await notices(e.id)).toHaveLength(1);
});
it("rolls back inbox and event progress if the consumption receipt cannot commit", async () => {
  const e = await fixture(),
    q = queue();
  await q.publisher.publishNext(e.id);
  const fn = `qa_queue_${randomUUID().replaceAll("-", "")}`;
  await pool.query(
    `create function private.${fn}() returns trigger language plpgsql as $$begin if new.event_id='${e.id}'::uuid and new.status='consumed' then raise exception 'synthetic commit failure'; end if;return new;end$$;create trigger ${fn} before update on private.outbox_publications for each row execute function private.${fn}()`,
  );
  try {
    expect(await q.consumer.poll()).toMatchObject({
      failed: 1,
      acknowledged: 0,
    });
    expect((await state(e.id)).processed_at).toBeNull();
    expect(await notices(e.id)).toHaveLength(0);
  } finally {
    await pool.query(
      `drop trigger ${fn} on private.outbox_publications;drop function private.${fn}()`,
    );
  }
  expect(await q.consumer.poll()).toMatchObject({
    outcome: "applied",
    acknowledged: 1,
  });
});
it("holds exhausted publication retries and requires an audited MFA-admin replay generation", async () => {
  const e = await fixture(),
    q = queue({ rejectSend: true });
  for (let i = 0; i < 6; i++) {
    await pool.query(
      "update private.outbox_publications set next_attempt_at=clock_timestamp() where event_id=$1",
      [e.id],
    );
    expect(await q.publisher.publishNext(e.id)).toBe("retry_or_held");
  }
  expect((await pubs(e.id))[0]).toMatchObject({ status: "held", attempts: 6 });
  expect((await state(e.id)).dead_lettered_at).not.toBeNull();
  expect(JSON.stringify(await pubs(e.id))).not.toContain(
    "PRIVATE_PROVIDER_FAILURE",
  );
  const old = (await pubs(e.id))[0],
    body = publicationBody(old);
  for (const actor of [
    undefined,
    f.people.requester,
    f.people.practitioner,
    f.people.password,
  ]) {
    const r = await fetch(
      `http://localhost:4100/api/v1/admin/outbox/${e.id}/retry`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(actor ? { authorization: `Bearer ${actor.token}` } : {}),
        },
        body: JSON.stringify({ reason: "Synthetic queue recovery test" }),
      },
    );
    expect([401, 403]).toContain(r.status);
  }
  const replay = await fetch(
    `http://localhost:4100/api/v1/admin/outbox/${e.id}/retry`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${f.people.admin.token}`,
      },
      body: JSON.stringify({ reason: "Synthetic queue recovery test" }),
    },
  );
  expect(replay.status).toBe(200);
  expect((await state(e.id)).replay_count).toBe(1);
  expect(await consumeOutboxPublication(source, body)).toBe("stale");
  expect(await notices(e.id)).toHaveLength(0);
  q.change.rejectSend = false;
  expect(await q.publisher.publishNext(e.id)).toBe("published");
  expect(await q.consumer.poll()).toMatchObject({
    outcome: "applied",
    acknowledged: 1,
  });
  expect(await notices(e.id)).toHaveLength(1);
});
it("rejects forged, oversized, foreign and never-started publication pointers without fanout", async () => {
  const e = await fixture(),
    c = await claim(e);
  for (const body of [
    "bad",
    "x".repeat(1025),
    JSON.stringify({
      ...JSON.parse(publicationBody(c)),
      recipient: f.people.admin.id,
    }),
    publicationBody({ ...c, id: randomUUID() }),
    publicationBody(c),
  ])
    expect(await consumeOutboxPublication(source, body)).toBe("invalid");
  await startOutboxPublication(source, c);
  expect(
    await consumeOutboxPublication(
      outboxQueueSource({ ...configuration, queueName: "foreign" }),
      publicationBody(c),
    ),
  ).toBe("invalid");
  expect(await notices(e.id)).toHaveLength(0);
});
it("verifies exact account, role, queue policies, encryption and redrive before any send/receive", async () => {
  const e = await fixture();
  for (const change of [
    { account: "000000000000" },
    { role: "foreign-role" },
    { attributes: { QueueArn: "foreign" } },
    { attributes: { Policy: "{}" } },
    { attributes: { SqsManagedSseEnabled: "false" } },
    { attributes: { FifoQueue: "true" } },
    { attributes: { RedrivePolicy: "{}" } },
    { attributes: { VisibilityTimeout: "60" } },
  ]) {
    const q = queue(change);
    await expect(q.publisher.publishNext(e.id)).rejects.toThrow();
    await expect(q.consumer.poll()).rejects.toThrow();
    expect(
      q.calls.some((c) => ["SendMessage", "ReceiveMessage"].includes(c.op)),
    ).toBe(false);
  }
  expect(await pubs(e.id)).toHaveLength(0);
  expect(() => createOutboxSqs(configuration, "publisher")).toThrow(
    "intercepted",
  );
  const q = queue();
  await expect(q.consumer.publishNext(e.id)).rejects.toThrow("Publisher");
  await expect(q.publisher.poll()).rejects.toThrow("Consumer");
});
it("uses real restricted-runtime grants and keeps publication rows inaccessible to clients", async () => {
  const e = await fixture(),
    q = queue();
  await q.publisher.publishNext(e.id);
  const script = `import fs from 'node:fs';import {pool} from './apps/api/src/db.ts';import {outboxQueueSource} from './apps/api/src/outbox-queue-source.ts';import {consumeOutboxPublication} from './apps/api/src/outbox-queue.ts';(async()=>{const x=JSON.parse(fs.readFileSync(0,'utf8'));console.log(await consumeOutboxPublication(outboxQueueSource(x.configuration),x.body));await pool.end()})()`;
  expect(
    execFileSync(process.execPath, ["--import", "tsx", "-e", script], {
      env: {
        ...process.env,
        ...parse(fs.readFileSync(".env.local")),
        PITCHSIDE_DB_CONTEXT: "",
      },
      input: JSON.stringify({ configuration, body: q.messages[0].Body }),
      encoding: "utf8",
    }).trim(),
  ).toBe("applied");
  expect(
    (
      await one(
        pool,
        "select has_table_privilege('authenticated','private.outbox_publications','select') allowed",
      )
    ).allowed,
  ).toBe(false);
  const runtime = new pg.Pool({
    connectionString: parse(fs.readFileSync(".env.local")).DATABASE_URL,
  });
  try {
    await expect(
      runtime.query(
        "delete from private.outbox_publications where event_id=$1",
        [e.id],
      ),
    ).rejects.toMatchObject({ code: "42501" });
  } finally {
    await runtime.end();
  }
});

it("serializes simultaneous consumers even when queue visibility overlaps", async () => {
  const e = await fixture(),
    q = queue();
  await q.publisher.publishNext(e.id);
  const body = q.messages[0].Body;
  const outcomes = await Promise.all([
    consumeOutboxPublication(source, body),
    consumeOutboxPublication(source, body),
  ]);
  expect(outcomes.filter((x) => x === "applied")).toHaveLength(1);
  expect(
    outcomes.every((x) => ["applied", "duplicate", "busy"].includes(x)),
  ).toBe(true);
  expect(await consumeOutboxPublication(source, body)).toBe("duplicate");
  expect(await notices(e.id)).toHaveLength(1);
});
it("keeps a crashed sixth publication held and exposes minimal queue diagnostics to MFA admins", async () => {
  const e = await fixture(),
    c = await claim(e);
  await pool.query(
    "update private.outbox_publications set attempts=6,lease_expires_at=clock_timestamp()-interval '1 second' where id=$1",
    [c.id],
  );
  expect(await claimOutboxPublication(source, e.id)).toBeNull();
  expect((await pubs(e.id))[0].status).toBe("held");
  const page = await readAdminQueue("outbox", { q: e.id });
  expect(JSON.stringify(page)).toContain("publication_attempts");
  expect(JSON.stringify(page)).not.toContain(source.scope);
  expect(JSON.stringify(page)).not.toContain(source.queueArn);
  expect(JSON.stringify(page)).toContain("QUEUE_PUBLISH_FAILED");
});
it("allows only one of local fanout or queue enlistment to own an unbound event", async () => {
  const e = await one(
    pool,
    "insert into private.outbox(event_type,resource_type,resource_id,recipient_ids) values('preferences.changed','profile',$1,$2) returning *",
    [f.people.requester.id, [f.people.requester.id]],
  );
  events.push(e.id);
  const [c] = await Promise.all([
    claimOutboxPublication(source, e.id),
    processEvents(),
  ]);
  if (c) {
    expect((await state(e.id)).queue_scope).toBe(source.scope);
    expect(await startOutboxPublication(source, c)).toBe(true);
    expect(await consumeOutboxPublication(source, publicationBody(c))).toBe(
      "applied",
    );
  } else
    await expect
      .poll(
        async () => {
          await processEvents();
          return (await state(e.id)).processed_at;
        },
        { timeout: 10000 },
      )
      .not.toBeNull();
  expect(await notices(e.id)).toHaveLength(1);
});
it("does not let published but unconsumed jobs starve a later due publication", async () => {
  for (let i = 0; i < 42; i++) {
    const e = await fixture(),
      c = await claim(e);
    await pool.query(
      "update private.outbox set created_at='1999-01-01' where id=$1",
      [e.id],
    );
    await startOutboxPublication(source, c);
    expect(
      await finishOutboxPublication(source, c, `published-${randomUUID()}`),
    ).toBe(true);
  }
  const next = await fixture();
  await pool.query(
    "update private.outbox set created_at='2000-01-01' where id=$1",
    [next.id],
  );
  const c = await claimOutboxPublication(source);
  expect(c?.event_id).toBe(next.id);
});
it("holds a failed operations publication without recursively publishing a failure alert", async () => {
  const e = await fixture("ops.provider_outage"),
    q = queue({ rejectSend: true });
  await pool.query("update private.outbox set recipient_ids=$2 where id=$1", [
    e.id,
    [f.people.admin.id],
  ]);
  for (let i = 0; i < 6; i++) {
    await pool.query(
      "update private.outbox_publications set next_attempt_at=clock_timestamp() where event_id=$1",
      [e.id],
    );
    await q.publisher.publishNext(e.id);
  }
  expect((await pubs(e.id))[0]).toMatchObject({ status: "held", attempts: 6 });
  expect((await state(e.id)).dead_lettered_at).not.toBeNull();
  expect(
    await rows(pool, "select id from private.outbox where resource_id=$1", [
      e.id,
    ]),
  ).toHaveLength(0);
});
