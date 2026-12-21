import { offlineEmailCapacityPolicy } from "./helpers/email-capacity-policy.ts";
import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID, createHash } from "node:crypto";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import {
  claimNextEmail,
  recoverExpiredEmailClaims,
  claimLockedEmail,
} from "../apps/api/src/events.ts";
import { emailQueueSource } from "../apps/api/src/email-queue-source.ts";
import { outboxQueuePolicy } from "../apps/api/src/outbox-queue-source.ts";
import {
  claimEmailPublication,
  startEmailPublication,
  finishEmailPublication,
  consumeEmailPublication,
  emailPublicationBody,
} from "../apps/api/src/email-queue.ts";
import { createEmailSqs } from "../apps/api/src/email-sqs.ts";
import { readAdminQueue } from "../apps/api/src/admin-queues.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
const configuration = {
  region: "eu-west-1",
  accountId: "123456789012",
  queueName: `qa-email-${randomUUID()}`,
  publisherRole: "pitchside-email-relay",
  consumerRole: "pitchside-email-worker",
  configurationSet: "offline-email-queue",
};
const source = emailQueueSource(configuration);
let f: RefundFixture;
const clients: ReturnType<typeof createEmailSqs>[] = [];
const ids: string[] = [];
const capacityPolicy = offlineEmailCapacityPolicy();
beforeAll(async () => {
  await capacityPolicy.setup();
  f = await createRefundFixture();
});
afterAll(async () => {
  clients.forEach((c) => c.close());
  await cleanupRefundFixture(f, { providerProbeScopes: [source.scope] });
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
    f.events.push(e.id);
    const n = await one(
      db,
      "insert into public.notifications(event_id,user_id,title,body,href,category) values($1,$2,'Email queue QA','Private body','/profile','SECURITY') returning id",
      [e.id, f.people.requester.id],
    );
    const d = await one(
      db,
      "insert into private.deliveries(notification_id,user_id,channel,status,email_provider,email_provider_scope,email_queue_scope) values($1,$2,'email','queued','ses',$3,$4) returning *",
      [n.id, f.people.requester.id, source.providerScope, source.scope],
    );
    ids.push(d.id);
    return d;
  });
}
const state = (id: string) =>
  one(pool, "select * from private.deliveries where id=$1", [id]);
const pubs = (id: string) =>
  rows(
    pool,
    "select * from private.email_publications where delivery_id=$1 order by delivery_attempt",
    [id],
  );
const due = async (id: string) => {
  await pool.query(
    "update private.deliveries set next_attempt_at=now()-interval '1 second' where id=$1",
    [id],
  );
  await pool.query(
    "update private.email_publications set next_attempt_at=now()-interval '1 second' where delivery_id=$1",
    [id],
  );
};
async function published() {
  const d = await fixture(),
    c = (await claimEmailPublication(source, d.id))!;
  expect(c).not.toBeNull();
  expect(await startEmailPublication(source, c)).toBe(true);
  expect(await finishEmailPublication(source, c, "offline-queue-id")).toBe(
    true,
  );
  return { d, c, body: emailPublicationBody(c) };
}
const noSend = {
  kind: "ses" as const,
  scope: source.providerScope,
  send: async () => {
    throw Error("Unexpected SES IO");
  },
};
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
    const c = createEmailSqs(configuration, role, {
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
          if (req.hostname.startsWith("email.")) {
            calls.push({ op: "SES", v: JSON.parse(body) });
            await change.onSES?.();
            if (change.loseSES) throw Error("PRIVATE_SES_FAILURE");
            if (change.rejectSES)
              return {
                response: {
                  statusCode: 429,
                  headers: {
                    "content-type": "application/json",
                    "x-amzn-errortype": "TooManyRequestsException",
                  },
                  body: Buffer.from(
                    JSON.stringify({
                      __type: "TooManyRequestsException",
                      message: "private",
                    }),
                  ),
                },
              };
            return json({ MessageId: randomUUID() });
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
it("commits minimal queue pointer, one SES send and receipt before acknowledgement", async () => {
  const d = await fixture(),
    q = queue({
      onDelete: async () => {
        expect((await state(d.id)).status).toBe("accepted");
        expect((await pubs(d.id))[0].consumed_at).not.toBeNull();
      },
    });
  expect(await q.publisher.publishNext(d.id)).toBe("published");
  expect(Object.keys(JSON.parse(q.messages[0].Body)).sort()).toEqual([
    "deliveryId",
    "kind",
    "publicationId",
  ]);
  expect(q.messages[0].Body).not.toContain(f.people.requester.email);
  expect(await q.consumer.poll()).toMatchObject({
    outcome: "applied",
    acknowledged: 1,
    failed: 0,
  });
  const sends = q.calls.filter((x) => x.op === "SES");
  expect(sends).toHaveLength(1);
  expect(sends[0].v.Destination.ToAddresses).toEqual([
    f.people.requester.email,
  ]);
  expect((await state(d.id)).attempts).toBe(1);
});
it("does not send again when queue delete fails after accepted email", async () => {
  const d = await fixture(),
    q = queue({ failDelete: true });
  await q.publisher.publishNext(d.id);
  expect(await q.consumer.poll()).toMatchObject({ acknowledged: 0, failed: 1 });
  q.change.failDelete = false;
  expect(await q.consumer.poll()).toMatchObject({
    outcome: "duplicate",
    acknowledged: 1,
  });
  expect(q.calls.filter((x) => x.op === "SES")).toHaveLength(1);
});
it("does not let duplicate or concurrent queue copies send during an active claim", async () => {
  const d = await fixture(),
    q = queue();
  await q.publisher.publishNext(d.id);
  let ready!: () => void, release!: () => void;
  const entered = new Promise<void>((r) => (ready = r)),
    gate = new Promise<void>((r) => (release = r));
  q.change.onSES = async () => {
    ready();
    await gate;
  };
  const first = q.consumer.poll();
  await entered;
  try {
    expect(await q.consumer.poll()).toMatchObject({
      outcome: "busy",
      acknowledged: 0,
    });
    expect(await claimNextEmail(d.id, "ses")).toBeNull();
  } finally {
    release();
  }
  expect(await first).toMatchObject({ acknowledged: 1 });
  expect(q.calls.filter((x) => x.op === "SES")).toHaveLength(1);
});
it("recovers a pre-send crash using a new publication and never reuses the old pointer", async () => {
  const { d, c, body } = await published();
  await transaction(async (db) => {
    await one(db, "select id from private.deliveries where id=$1 for update", [
      d.id,
    ]);
    const claim = await claimLockedEmail(db, d.id);
    await db.query(
      "update private.email_publications set delivery_claim_token=$2 where id=$1",
      [c.id, claim.claim_token],
    );
    await db.query(
      "update private.deliveries set lease_expires_at=now()-interval '1 second' where id=$1",
      [d.id],
    );
  });
  await recoverExpiredEmailClaims();
  expect((await state(d.id)).status).toBe("queued");
  expect(await consumeEmailPublication(source, body, noSend)).toBe("stale");
  await due(d.id);
  const q = queue();
  await q.publisher.publishNext(d.id);
  expect(await q.consumer.poll()).toMatchObject({ acknowledged: 1 });
  expect((await state(d.id)).attempts).toBe(2);
  expect(await pubs(d.id)).toHaveLength(2);
});
it("holds lost SES acceptance response and acknowledges durable ambiguity without resend", async () => {
  const d = await fixture(),
    q = queue({ loseSES: true });
  await q.publisher.publishNext(d.id);
  const copy = { ...q.messages[0], ReceiptHandle: randomUUID() };
  expect(await q.consumer.poll()).toMatchObject({ acknowledged: 1 });
  expect((await state(d.id)).status).toBe("ambiguous");
  q.messages.push(copy);
  expect(await q.consumer.poll()).toMatchObject({
    outcome: "duplicate",
    acknowledged: 1,
  });
  expect(await claimEmailPublication(source, d.id)).toBeNull();
  expect(q.calls.filter((x) => x.op === "SES")).toHaveLength(1);
});
it("turns an expired post-boundary claim into held ambiguity", async () => {
  const { d, c, body } = await published();
  await transaction(async (db) => {
    await one(db, "select id from private.deliveries where id=$1 for update", [
      d.id,
    ]);
    const claim = await claimLockedEmail(db, d.id);
    await db.query(
      "update private.email_publications set delivery_claim_token=$2 where id=$1",
      [c.id, claim.claim_token],
    );
    await db.query(
      "update private.deliveries set smtp_started_at=now(),lease_expires_at=now()-interval '1 second' where id=$1",
      [d.id],
    );
  });
  await recoverExpiredEmailClaims();
  expect(await consumeEmailPublication(source, body, noSend)).toBe("held");
  expect((await state(d.id)).status).toBe("ambiguous");
});
it("retries explicit SES rejection through a new intent, bounded at six sends", async () => {
  const d = await fixture(),
    q = queue({ rejectSES: true });
  for (let i = 0; i < 6; i++) {
    await due(d.id);
    expect(await q.publisher.publishNext(d.id)).toBe("published");
    expect(await q.consumer.poll()).toMatchObject({ acknowledged: 1 });
  }
  expect((await state(d.id)).status).toBe("failed");
  expect((await state(d.id)).attempts).toBe(6);
  expect(await pubs(d.id)).toHaveLength(6);
  expect(await claimEmailPublication(source, d.id)).toBeNull();
});
it("rechecks current recipient access before SES after enqueue", async () => {
  const d = await fixture(),
    q = queue();
  await q.publisher.publishNext(d.id);
  await pool.query(
    "update public.profiles set account_state='closing' where id=$1",
    [f.people.requester.id],
  );
  try {
    expect(await q.consumer.poll()).toMatchObject({ acknowledged: 1 });
    expect((await state(d.id)).status).toBe("suppressed");
    expect(q.calls.filter((x) => x.op === "SES")).toHaveLength(0);
  } finally {
    await pool.query(
      "update public.profiles set account_state='active' where id=$1",
      [f.people.requester.id],
    );
  }
});
it("recovers a lost SQS publication response without duplicating SES", async () => {
  const d = await fixture(),
    q = queue({ loseResponse: true });
  expect(await q.publisher.publishNext(d.id)).toBe("retry_or_held");
  await due(d.id);
  q.change.loseResponse = false;
  expect(await q.publisher.publishNext(d.id)).toBe("published");
  expect(q.messages).toHaveLength(2);
  expect(await q.consumer.poll()).toMatchObject({ acknowledged: 1 });
  expect(await q.consumer.poll()).toMatchObject({
    outcome: "duplicate",
    acknowledged: 1,
  });
  expect(q.calls.filter((x) => x.op === "SES")).toHaveLength(1);
});
it("fences expired publisher claims and holds six rejected publications before any SES send", async () => {
  const d = await fixture(),
    c = (await claimEmailPublication(source, d.id))!;
  expect(await startEmailPublication(source, c)).toBe(true);
  expect(await startEmailPublication(source, c)).toBe(false);
  await pool.query(
    "update private.email_publications set lease_expires_at=now()-interval '1 second' where id=$1",
    [c.id],
  );
  const next = (await claimEmailPublication(source, d.id))!;
  expect(next.claim_token).not.toBe(c.claim_token);
  expect(await finishEmailPublication(source, c, "late")).toBe(false);
  await finishEmailPublication(source, next, null);
  const q = queue({ rejectSend: true });
  for (let i = 0; i < 4; i++) {
    await due(d.id);
    await q.publisher.publishNext(d.id);
  }
  expect((await pubs(d.id))[0]).toMatchObject({ status: "held", attempts: 6 });
  expect(await state(d.id)).toMatchObject({
    status: "failed",
    attempts: 0,
    error: "EMAIL_QUEUE_PUBLISH_FAILED",
  });
  expect(q.calls.filter((x) => x.op === "SES")).toHaveLength(0);
});
it("defers locked or not-due records and rejects malformed, foreign and never-started pointers", async () => {
  const { d, c, body } = await published(),
    db = await pool.connect();
  await db.query("begin");
  await db.query("select id from private.deliveries where id=$1 for update", [
    d.id,
  ]);
  try {
    expect(await consumeEmailPublication(source, body, noSend)).toBe("busy");
  } finally {
    await db.query("rollback");
    db.release();
  }
  await pool.query(
    "update private.deliveries set next_attempt_at=now()+interval '1 hour' where id=$1",
    [d.id],
  );
  expect(await consumeEmailPublication(source, body, noSend)).toBe("deferred");
  for (const b of [
    "x".repeat(1025),
    "{}",
    JSON.stringify({ ...JSON.parse(body), email: "evil@example.test" }),
    JSON.stringify({ ...JSON.parse(body), publicationId: randomUUID() }),
  ])
    expect(await consumeEmailPublication(source, b, noSend)).toBe("invalid");
  expect(
    await consumeEmailPublication(
      { ...source, scope: "foreign" },
      body,
      noSend,
    ),
  ).toBe("invalid");
  expect(
    await consumeEmailPublication(source, body, {
      ...noSend,
      scope: "foreign",
    }),
  ).toBe("invalid");
  const d2 = await fixture(),
    c2 = (await claimEmailPublication(source, d2.id))!;
  expect(
    await consumeEmailPublication(source, emailPublicationBody(c2), noSend),
  ).toBe("invalid");
});
it("keeps transport/queue bindings immutable and excludes queue-owned work from Mailpit", async () => {
  const { d, c } = await published();
  expect(await claimNextEmail(d.id)).toBeNull();
  expect(await claimNextEmail(d.id, "ses")).toBeNull();
  await expect(
    pool.query(
      "update private.deliveries set email_queue_scope=null where id=$1",
      [d.id],
    ),
  ).rejects.toThrow();
  await expect(
    pool.query(
      "update private.deliveries set email_provider='mailpit',email_provider_scope='local' where id=$1",
      [d.id],
    ),
  ).rejects.toThrow();
  await expect(
    pool.query(
      "update private.email_publications set delivery_attempt=1 where id=$1",
      [c.id],
    ),
  ).rejects.toThrow();
});
it("validates SDK caller, source policy and role before DB claim; refuses local network activation", async () => {
  const d = await fixture();
  for (const change of [
    { account: "999999999999" },
    { role: "other-role" },
    { attributes: { Policy: "{}" } },
    { attributes: { SqsManagedSseEnabled: "false" } },
    { attributes: { VisibilityTimeout: "30" } },
  ]) {
    const q = queue(change);
    await expect(q.publisher.publishNext(d.id)).rejects.toThrow();
    expect(await pubs(d.id)).toHaveLength(0);
    expect(q.calls.filter((x) => x.op === "SendMessage")).toHaveLength(0);
  }
  const q = queue();
  await expect(q.consumer.publishNext(d.id)).rejects.toThrow("Publisher");
  await expect(q.publisher.poll()).rejects.toThrow("Consumer");
  expect(() => createEmailSqs(configuration, "publisher")).toThrow();
  expect(() => createEmailSqs(configuration, "consumer")).toThrow();
});
it("prevents role escalation and unsafe retry of a queue-bound failed email; safe admin projection", async () => {
  const d = await fixture();
  await pool.query(
    "update private.deliveries set status='failed',error='EMAIL_QUEUE_PUBLISH_FAILED' where id=$1",
    [d.id],
  );
  for (const [actor, status] of [
    [undefined, 401],
    [f.people.requester, 403],
    [f.people.practitioner, 403],
    [f.people.password, 403],
    [f.people.admin, 409],
  ] as const) {
    const r = await fetch(
      `http://localhost:4100/api/v1/admin/deliveries/${d.id}/retry`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(actor ? { authorization: `Bearer ${actor.token}` } : {}),
        },
        body: "{}",
      },
    );
    expect(r.status).toBe(status);
  }
  const page = await readAdminQueue("deliveries", { q: d.id });
  const record = page.items.find((x: any) => x.id === d.id);
  expect(record).toMatchObject({ queued_transport: true, status: "failed" });
  expect(JSON.stringify(record)).not.toContain(source.scope);
  expect(JSON.stringify(record)).not.toContain(source.providerScope);
});
it("does not resend accepted email after a publication receipt write fails", async () => {
  const d = await fixture(),
    q = queue();
  await q.publisher.publishNext(d.id);
  const c = (await pubs(d.id))[0];
  await pool.query(
    `create function private.qa_email_receipt_failure() returns trigger language plpgsql as $$ begin if new.id='${c.id}'::uuid and new.status='consumed' then raise exception 'Synthetic receipt failure';end if;return new;end $$;create trigger qa_email_receipt_failure before update on private.email_publications for each row execute function private.qa_email_receipt_failure()`,
  );
  try {
    expect(await q.consumer.poll()).toMatchObject({
      acknowledged: 0,
      failed: 1,
    });
    expect((await state(d.id)).status).toBe("accepted");
    expect((await pubs(d.id))[0].consumed_at).toBeNull();
  } finally {
    await pool.query(
      "drop trigger qa_email_receipt_failure on private.email_publications;drop function private.qa_email_receipt_failure()",
    );
  }
  expect(await q.consumer.poll()).toMatchObject({
    outcome: "stale",
    acknowledged: 1,
  });
  expect(q.calls.filter((x) => x.op === "SES")).toHaveLength(1);
});
it("fences the publisher response when consumption finishes before SendMessage returns", async () => {
  const d = await fixture(),
    q = queue();
  q.change.onSend = async () => {
    expect(await q.consumer.poll()).toMatchObject({ acknowledged: 1 });
  };
  expect(await q.publisher.publishNext(d.id)).toBe("stale");
  expect((await pubs(d.id))[0].status).toBe("consumed");
  expect(q.calls.filter((x) => x.op === "SES")).toHaveLength(1);
});
it("enforces private table privileges and rejects a queue binding with no provider", async () => {
  const d = await fixture(),
    c = (await claimEmailPublication(source, d.id))!;
  for (const role of ["anon", "authenticated"])
    await expect(
      transaction(async (db) => {
        await db.query(`set local role ${role}`);
        await db.query("select * from private.email_publications");
      }),
    ).rejects.toThrow();
  const { default: pg } = await import("pg");
  const { parse } = await import("dotenv");
  const fs = await import("node:fs");
  const runtime = new pg.Pool({
    connectionString: parse(fs.readFileSync(".env.local")).DATABASE_URL,
  });
  try {
    expect((await one(runtime, "select current_user name")).name).toBe(
      "pitchside_api",
    );
    await expect(
      runtime.query("delete from private.email_publications where id=$1", [
        c.id,
      ]),
    ).rejects.toThrow("permission denied");
    expect(
      (
        await one(
          runtime,
          "select id from private.email_publications where id=$1",
          [c.id],
        )
      ).id,
    ).toBe(c.id);
  } finally {
    await runtime.end();
  }
  await expect(
    pool.query(
      "insert into private.deliveries(notification_id,user_id,channel,status,email_queue_scope) values($1,$2,'email','queued',$3)",
      [d.notification_id, f.people.admin.id, source.scope],
    ),
  ).rejects.toThrow("email_queue_binding");
});
it("claims and consumes publications with the restricted runtime role", async () => {
  // A separate process prevents the administrative test pool from masking a missing grant.
  const { execFileSync } = await import("node:child_process");
  const { parse } = await import("dotenv");
  const fs = await import("node:fs");
  const d = await fixture();
  const env = {
    ...process.env,
    ...parse(fs.readFileSync(".env.local")),
    PITCHSIDE_DB_CONTEXT: "runtime",
  };
  const code = `import {pool} from './apps/api/src/db.ts';import {claimEmailPublication,startEmailPublication,finishEmailPublication,emailPublicationBody,consumeEmailPublication} from './apps/api/src/email-queue.ts';const s=${JSON.stringify(source)};const c=await claimEmailPublication(s,${JSON.stringify(d.id)});if(!c||!await startEmailPublication(s,c)||!await finishEmailPublication(s,c,'runtime-offline'))throw Error('runtime publish');const outcome=await consumeEmailPublication(s,emailPublicationBody(c),{kind:'ses',scope:s.providerScope,send:async()=>({messageId:'runtime-offline-ses'})});if(outcome!=='applied')throw Error(outcome);await pool.end();`;
  execFileSync(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", code],
    { env, stdio: "pipe" },
  );
  expect((await state(d.id)).status).toBe("accepted");
  expect((await pubs(d.id))[0].status).toBe("consumed");
});
it("holds an operations email publication without another failure alert", async () => {
  const d = await fixture(),
    q = queue({ rejectSend: true });
  await pool.query(
    "update private.outbox set event_type='ops.provider_outage',recipient_ids=$2 where id=(select event_id from public.notifications where id=(select notification_id from private.deliveries where id=$1))",
    [d.id, [f.people.admin.id]],
  );
  for (let i = 0; i < 6; i++) {
    await due(d.id);
    await q.publisher.publishNext(d.id);
  }
  expect((await pubs(d.id))[0]).toMatchObject({ status: "held", attempts: 6 });
  expect(await state(d.id)).toMatchObject({
    status: "failed",
    error: "EMAIL_QUEUE_PUBLISH_FAILED",
  });
  expect(
    await rows(pool, "select id from private.outbox where resource_id=$1", [
      d.id,
    ]),
  ).toHaveLength(0);
});
