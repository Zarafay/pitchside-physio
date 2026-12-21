import { offlineEmailCapacityPolicy } from "./helpers/email-capacity-policy.ts";
import { beforeAll, afterAll, afterEach, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { createNotificationRuntime } from "../apps/api/src/notification-runtime.ts";
import {
  claimNextEmail,
  claimLockedEmail,
  recoverExpiredEmailClaims,
  runWorker,
  fanoutEventBatch,
} from "../apps/api/src/events.ts";
import { bindFanoutEmailQueue } from "../apps/api/src/fanout-email-routing.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import {
  pipelineConfiguration,
  pipelineProvider,
  type Stage,
} from "./helpers/notification-runtime-provider.ts";
const tag = randomUUID(),
  config = pipelineConfiguration(tag),
  source = pipelineProvider(config);
const probeScopes = new Set([
  source.outbox.scope,
  source.email.scope,
  source.feedback.scope,
]);
let f: RefundFixture;
const runtimes: ReturnType<typeof createNotificationRuntime>[] = [];
const capacityPolicy = offlineEmailCapacityPolicy();
beforeAll(async () => {
  await capacityPolicy.setup();
  f = await createRefundFixture();
});
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((r) => r.stop()));
});
afterAll(async () => {
  await cleanupRefundFixture(f, { providerProbeScopes: [...probeScopes] });
  await pool.query(
    "delete from private.email_feedback_holds where queue_arn=$1",
    [source.feedback.queueArn],
  );
  await capacityPolicy.cleanup();
  await pool.end();
});
const event = (id: string) =>
  one(pool, "select * from private.outbox where id=$1", [id]);
const delivery = (id: string) =>
  one(
    pool,
    "select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=$1 and d.channel='email'",
    [id],
  );
async function fixture(type = "preferences.changed") {
  return one(
    pool,
    "insert into private.outbox(event_type,resource_type,resource_id,recipient_ids,actor_id,queue_scope,created_at) values($1,'profile',$2,$3,$2,$4,clock_timestamp()-interval '90 seconds') returning *",
    [type, f.people.requester.id, [f.people.requester.id], source.outbox.scope],
  );
}
async function isolated<T>(ids: string[], action: () => Promise<T>) {
  const db = await pool.connect();
  try {
    await db.query("begin");
    await db.query(
      "select id from private.outbox where not(id=any($1::uuid[])) for update",
      [ids],
    );
    await db.query(
      "select d.id from private.deliveries d left join public.notifications n on n.id=d.notification_id where not(coalesce(n.event_id,d.invitation_event_id)=any($1::uuid[])) for update of d",
      [ids],
    );
    return await action();
  } finally {
    await db.query("rollback");
    db.release();
  }
}
function runtime(
  p: ReturnType<typeof pipelineProvider>,
  kind: Stage,
  options: Parameters<typeof createNotificationRuntime>[2] = {},
) {
  [p.outbox.scope, p.email.scope, p.feedback.scope].forEach((scope) =>
    probeScopes.add(scope),
  );
  const r = createNotificationRuntime(
    p.configuration(kind),
    p.offline(kind),
    options,
  );
  runtimes.push(r);
  return r;
}
async function fanout(p: ReturnType<typeof pipelineProvider>) {
  await runtime(p, "outbox-publisher").runOnce();
  await runtime(p, "outbox-consumer").runOnce();
}
it.each([
  "outbox-publisher",
  "outbox-consumer",
  "email-publisher",
  "email-consumer",
  "ses-feedback",
] as const)("blocks non-intercepted local activation of %s", (kind) => {
  expect(() => createNotificationRuntime(source.configuration(kind))).toThrow();
});
it("rejects invalid intervals, missing downstream routing and cross-account/overlapping queues before SDK IO", () => {
  expect(() =>
    createNotificationRuntime(
      source.configuration("email-consumer"),
      source.offline("email-consumer"),
      { intervalMs: 0 },
    ),
  ).toThrow();
  expect(() =>
    createNotificationRuntime(
      { kind: "outbox-consumer", queue: config.outbox } as any,
      source.offline("outbox-consumer"),
    ),
  ).toThrow();
  for (const email of [
    { ...config.email, accountId: "987654321098" },
    { ...config.email, queueName: config.outbox.queueName },
    { ...config.email, queueName: config.outbox.queueName + "-dlq" },
  ])
    expect(() =>
      createNotificationRuntime(
        { kind: "outbox-consumer", queue: config.outbox, email },
        source.offline("outbox-consumer"),
      ),
    ).toThrow();
  expect(source.calls).toHaveLength(0);
});
it("runs event-to-inbox-to-SES-to-feedback through five runtimes, with durable state before each acknowledgement", async () => {
  const e = await fixture(),
    p = pipelineProvider(config);
  let d: any;
  p.options.beforeDelete = async (kind) => {
    if (kind === "outbox-consumer") {
      expect((await event(e.id)).processed_at).toBeTruthy();
      d = await delivery(e.id);
      expect(d.email_queue_scope).toBe(p.email.scope);
    }
    if (kind === "email-consumer")
      expect((await delivery(e.id)).status).toBe("accepted");
    if (kind === "ses-feedback")
      expect((await delivery(e.id)).email_feedback_status).toBe("delivered");
  };
  await isolated([e.id], async () => {
    await fanout(p);
    expect(await claimNextEmail(d.id)).toBeNull();
    expect(await claimNextEmail(d.id, "ses")).toBeNull();
    await runtime(p, "email-publisher").runOnce();
    await runtime(p, "email-consumer").runOnce();
    expect(p.sends).toHaveLength(1);
    p.feedbackFor(p.sends[0]);
    const feedback = runtime(p, "ses-feedback");
    await feedback.runOnce();
    expect(feedback.snapshot().counters).toMatchObject({
      applied: 1,
      acknowledged: 1,
      failed: 0,
    });
  });
  expect((await delivery(e.id)).email_feedback_status).toBe("delivered");
  expect([...p.messages.values()].every((q) => q.length === 0)).toBe(true);
  expect(p.sends[0].input.FromEmailAddress).toBe(
    "Pitchside Physio <support@example.test>",
  );
});
it("executes the entire intercepted pipeline with the actual restricted database role", async () => {
  const e = await fixture();
  await isolated([e.id], async () => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PITCHSIDE_DB_CONTEXT: "runtime",
    };
    delete env.DATABASE_URL;
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["--import", "tsx", "tests/helpers/notification-runtime-child.ts", tag],
      { env, timeout: 20000 },
    );
    const result = JSON.parse(stdout.trim());
    expect(result.role).toBe("pitchside_api");
    expect(result.sends).toBe(1);
    expect(
      result.stages.every(
        (s: any) =>
          s.phase === "stopped" && s.tasks.every((t: any) => t.failed === 0),
      ),
    ).toBe(true);
  });
  expect((await delivery(e.id)).email_feedback_status).toBe("delivered");
}, 25000);
it("rolls back partial fanout when transport binding fails, then retries without duplicate inbox or email", async () => {
  const e = await fixture(),
    p = pipelineProvider(config);
  await pool.query(
    `create function private.qa_email_routing_fault() returns trigger language plpgsql set search_path='' as $$ begin if new.email_queue_scope is not null and new.notification_id in(select id from public.notifications where event_id='${e.id}'::uuid) then raise exception 'SYNTHETIC_PRIVATE_ROUTING_FAILURE';end if;return new;end $$;create trigger qa_email_routing_fault before update on private.deliveries for each row execute function private.qa_email_routing_fault();`,
  );
  try {
    await isolated([e.id], async () => {
      await fanout(p);
      expect(await delivery(e.id)).toBeUndefined();
      expect(
        await rows(
          pool,
          "select id from public.notifications where event_id=$1",
          [e.id],
        ),
      ).toHaveLength(0);
      expect(await event(e.id)).toMatchObject({
        processed_at: null,
        attempts: 1,
        error: "FANOUT_FAILED",
      });
    });
  } finally {
    await pool.query(
      "drop trigger qa_email_routing_fault on private.deliveries;drop function private.qa_email_routing_fault();",
    );
  }
  await pool.query(
    "update private.outbox set next_attempt_at=clock_timestamp() where id=$1",
    [e.id],
  );
  await isolated([e.id], () => fanout(p));
  expect(
    await rows(pool, "select id from public.notifications where event_id=$1", [
      e.id,
    ]),
  ).toHaveLength(1);
  expect((await delivery(e.id)).email_queue_scope).toBe(p.email.scope);
});
it("does not rebind existing delivery ownership or change suppressed preferences", async () => {
  const e = await fixture("job.matched"),
    p = pipelineProvider(config);
  // Bind an explicitly suppressed email without reopening it; no external send.
  const n = await one(
    pool,
    "insert into public.notifications(event_id,user_id,title,body,href,category) values($1,$2,'Routing QA','Synthetic','/profile','DISCOVERY') returning id",
    [e.id, f.people.requester.id],
  );
  const d = await one(
    pool,
    "insert into private.deliveries(notification_id,user_id,channel,status,error) values($1,$2,'email','suppressed','Disabled in notification preferences') returning id",
    [n.id, f.people.requester.id],
  );
  await transaction((db) => bindFanoutEmailQueue(db, e.id, p.email, [n.id]));
  expect(await delivery(e.id)).toMatchObject({
    status: "suppressed",
    error: "Disabled in notification preferences",
    email_queue_scope: p.email.scope,
  });
  await expect(
    transaction((db) =>
      bindFanoutEmailQueue(
        db,
        e.id,
        pipelineProvider(pipelineConfiguration()).email,
        [n.id],
      ),
    ),
  ).rejects.toThrow("binding conflict");
  expect((await delivery(e.id)).id).toBe(d.id);
});
it("routes an address-only organisation invitation atomically without inventing an account", async () => {
  const p = pipelineProvider(config),
    owner = f.people.requester.id;
  const org = await one(
    pool,
    "insert into public.organisations(name,county) values('Runtime invitation QA','Dublin') returning id",
  );
  try {
    await pool.query(
      "insert into public.memberships(organisation_id,user_id,role) values($1,$2,'owner')",
      [org.id, owner],
    );
    const address = `runtime-invite-${randomUUID()}@example.test`;
    const invitation = await one(
      pool,
      "insert into public.organisation_invites(organisation_id,inviter_id,invitee_email,role) values($1,$2,$3,'finance') returning id,generation",
      [org.id, owner, address],
    );
    const e = await one(
      pool,
      "insert into private.outbox(event_type,resource_type,resource_id,actor_id,recipient_ids,metadata,queue_scope,created_at) values('organisation.invited','organisation',$1,$2,'{}',$3,$4,clock_timestamp()-interval '90 seconds') returning id",
      [
        org.id,
        owner,
        { invitation_id: invitation.id, generation: invitation.generation },
        p.outbox.scope,
      ],
    );
    await isolated([e.id], async () => {
      await fanout(p);
      const d = await one(
        pool,
        "select * from private.deliveries where invitation_event_id=$1",
        [e.id],
      );
      expect(d).toMatchObject({
        user_id: null,
        notification_id: null,
        email_queue_scope: p.email.scope,
        status: "queued",
      });
      expect(await claimNextEmail(d.id)).toBeNull();
      await runtime(p, "email-publisher").runOnce();
      await runtime(p, "email-consumer").runOnce();
      expect(p.sends).toHaveLength(1);
      expect(p.sends[0].input.Destination.ToAddresses).toEqual([address]);
      expect(
        (
          await one(pool, "select status from private.deliveries where id=$1", [
            d.id,
          ])
        ).status,
      ).toBe("accepted");
    });
    expect(
      await one(pool, "select id from public.profiles where email=$1", [
        address,
      ]),
    ).toBeUndefined();
  } finally {
    await pool.query(
      "delete from public.organisation_invites where organisation_id=$1",
      [org.id],
    );
    await pool.query(
      "delete from public.memberships where organisation_id=$1",
      [org.id],
    );
    await pool.query("delete from public.organisations where id=$1", [org.id]);
  }
});
it("email recovery cannot rewrite an expired non-email parent", async () => {
  const e = await fixture(),
    p = pipelineProvider(config);
  await isolated([e.id], () => fanout(p));
  const d = await one(
    pool,
    "select d.id from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=$1 and d.channel='push'",
    [e.id],
  );
  await pool.query(
    "update private.deliveries set status='sending',lease_expires_at=clock_timestamp()-interval '1 second' where id=$1",
    [d.id],
  );
  await recoverExpiredEmailClaims();
  expect(
    (
      await one(pool, "select status from private.deliveries where id=$1", [
        d.id,
      ])
    ).status,
  ).toBe("sending");
});
it("recovers only the selected SES queue and preserves a foreign queue claim", async () => {
  const a = await fixture(),
    b = await fixture(),
    p = pipelineProvider(config);
  await isolated([a.id, b.id], async () => {
    await fanout(p);
    await fanout(p);
  });
  const da = await delivery(a.id),
    db = await delivery(b.id);
  // A second source owns an independent fresh delivery, never rewrites a binding.
  const n = await one(
    pool,
    "insert into public.notifications(event_id,user_id,title,body,href,category) values($1,$2,'Other queue QA','Synthetic','/profile','SECURITY') returning id",
    [b.id, f.people.practitioner.id],
  );
  const other = pipelineProvider(pipelineConfiguration()).email;
  const foreign = await one(
    pool,
    "insert into private.deliveries(notification_id,user_id,channel,status,email_provider,email_provider_scope,email_queue_scope) values($1,$2,'email','queued','ses',$3,$4) returning id",
    [n.id, f.people.practitioner.id, other.providerScope, other.scope],
  );
  await transaction(async (tx) => {
    await claimLockedEmail(tx, da.id);
    await claimLockedEmail(tx, foreign.id);
  });
  await pool.query(
    "update private.deliveries set lease_expires_at=clock_timestamp()-interval '1 second' where id=any($1::uuid[])",
    [[da.id, foreign.id]],
  );
  // The always-running local Mailpit worker must not recover SES queue claims.
  await runWorker();
  expect(await recoverExpiredEmailClaims(p.email.scope)).toBe(1);
  expect((await delivery(a.id)).status).toBe("queued");
  expect(
    (
      await one(pool, "select status from private.deliveries where id=$1", [
        foreign.id,
      ])
    ).status,
  ).toBe("sending");
  // Keep the foreign fixture live until cleanup; only its own queue should recover it.
  await pool.query(
    "update private.deliveries set lease_expires_at=clock_timestamp()+interval '1 minute' where id=$1",
    [foreign.id],
  );
  expect(db.email_queue_scope).toBe(p.email.scope);
});
it("reports publication failures and malformed messages with fixed counters, without leaking diagnostics", async () => {
  const e = await fixture(),
    p = pipelineProvider(config, { failSend: true }),
    reports: string[] = [];
  await isolated([e.id], async () => {
    const r = runtime(p, "outbox-publisher", {
      onFailure: (name) => reports.push(name),
    });
    await r.runOnce();
    expect(r.snapshot().tasks[0].failed).toBe(1);
    expect(r.snapshot().counters.retry_or_held).toBe(1);
    expect(JSON.stringify(r.snapshot())).not.toContain("PRIVATE");
  });
  expect(reports).toEqual(["outbox-publisher"]);
  const consumer = runtime(p, "outbox-consumer");
  p.enqueue(p.outbox.queueUrl, "SYNTHETIC_INVALID_POINTER");
  await consumer.runOnce();
  expect(consumer.snapshot().counters).toMatchObject({
    invalid: 1,
    acknowledged: 0,
  });
  expect(consumer.snapshot().tasks[0].failed).toBe(1);
});
it("keeps a committed send safe when acknowledgement fails and another runtime receives it again", async () => {
  const e = await fixture(),
    p = pipelineProvider(config);
  await isolated([e.id], async () => {
    await fanout(p);
    await runtime(p, "email-publisher").runOnce();
    p.options.failDelete = true;
    const first = runtime(p, "email-consumer");
    await first.runOnce();
    expect(first.snapshot().counters.failed).toBe(1);
    expect(
      first.snapshot().tasks.find((t) => t.name === "email-consumer")!.failed,
    ).toBe(1);
    p.options.failDelete = false;
    const second = runtime(p, "email-consumer");
    await second.runOnce();
    expect(second.snapshot().counters).toMatchObject({
      duplicate: 1,
      acknowledged: 1,
    });
    expect(p.sends).toHaveLength(1);
  });
});
it("rejects a mismatched runtime role before claiming database work", async () => {
  const e = await fixture(),
    p = pipelineProvider(config, { wrongRole: "outbox-publisher" });
  await isolated([e.id], async () => {
    const r = runtime(p, "outbox-publisher");
    await r.runOnce();
    expect(r.snapshot().tasks[0].failed).toBe(1);
  });
  expect(
    await rows(
      pool,
      "select id from private.outbox_publications where event_id=$1",
      [e.id],
    ),
  ).toHaveLength(0);
  expect(p.calls.some((c) => c.operation === "SendMessage")).toBe(false);
});
it("drains an active SES send before destroying clients and stops scheduling afterward", async () => {
  const e = await fixture();
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>((r) => (release = r)),
    sending = new Promise<void>((r) => (started = r));
  const p = pipelineProvider(config, {
    beforeSend: async () => {
      started();
      await gate;
    },
  });
  await isolated([e.id], async () => {
    await fanout(p);
    await runtime(p, "email-publisher").runOnce();
    const r = runtime(p, "email-consumer", { intervalMs: 10 });
    try {
      r.start({ immediate: true });
      await sending;
      const stopped = r.stop();
      expect(r.stop()).toBe(stopped);
      await delay(20);
      expect(p.destroyed["email-consumer"]).toBeUndefined();
      release();
      await stopped;
      expect(p.destroyed["email-consumer"]).toBe(4);
      expect((await delivery(e.id)).status).toBe("accepted");
      const count = p.calls.length;
      await delay(25);
      await r.runOnce();
      expect(p.calls).toHaveLength(count);
      expect(() => r.start()).toThrow();
    } finally {
      release();
      await r.stop();
    }
  });
});
it("keeps recovery independent of a long poll and drains that poll before closing clients", async () => {
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>((r) => (release = r)),
    polling = new Promise<void>((r) => (started = r));
  const p = pipelineProvider(config, {
      beforeReceive: async (kind) => {
        if (kind === "email-consumer") {
          started();
          await gate;
        }
      },
    }),
    r = runtime(p, "email-consumer", { intervalMs: 10 });
  try {
    r.start({ immediate: true });
    await polling;
    await delay(45);
    expect(
      r.snapshot().tasks.find((t) => t.name === "email-recovery")!.completed,
    ).toBeGreaterThan(1);
    const stop = r.stop();
    expect(p.destroyed["email-consumer"]).toBeUndefined();
    release();
    await stop;
    expect(r.snapshot().phase).toBe("stopped");
  } finally {
    release();
    await r.stop();
  }
});
it("exposes held feedback without acknowledging it and records acknowledgement failures", async () => {
  const e = await fixture(),
    p = pipelineProvider(config);
  await isolated([e.id], async () => {
    await fanout(p);
    await runtime(p, "email-publisher").runOnce();
    await runtime(p, "email-consumer").runOnce();
  });
  const message = p.feedbackFor(p.sends[0]);
  const feedback = runtime(p, "ses-feedback");
  p.options.failDelete = true;
  await feedback.runOnce();
  expect(feedback.snapshot().counters).toMatchObject({
    applied: 1,
    failed: 1,
    acknowledged: 0,
  });
  expect(feedback.snapshot().tasks[0].failed).toBe(1);
  p.options.failDelete = false;
  await feedback.runOnce();
  expect(feedback.snapshot().counters).toMatchObject({
    duplicate: 1,
    acknowledged: 1,
  });
  p.enqueue(p.feedback.queueUrl, "invalid private feedback");
  await feedback.runOnce();
  expect(feedback.snapshot().counters.held).toBe(1);
  expect(p.messages.get(p.feedback.queueUrl)).toHaveLength(1);
  expect(JSON.stringify(feedback.snapshot())).not.toContain(message.Body);
});
