import { offlineEmailCapacityPolicy } from "./helpers/email-capacity-policy.ts";
import { beforeAll, afterAll, beforeEach, afterEach, it, expect } from "vitest";
import type { PoolClient } from "pg";
import { randomUUID } from "node:crypto";
import { pool, one, transaction } from "../apps/api/src/db.ts";
import catalog from "../output/planning/notification-event-catalog.v2.json" with { type: "json" };
import { notificationWorkClass } from "../apps/api/src/notification-work-class.ts";
import { notificationLaneConfigurations } from "../apps/api/src/notification-lanes.ts";
import { outboxQueueSource } from "../apps/api/src/outbox-queue-source.ts";
import { emailQueueSource } from "../apps/api/src/email-queue-source.ts";
import { createOutboxSqs } from "../apps/api/src/outbox-sqs.ts";
import { claimOutboxPublication } from "../apps/api/src/outbox-queue.ts";
import { claimEmailPublication } from "../apps/api/src/email-queue.ts";
import { createNotificationRuntime } from "../apps/api/src/notification-runtime.ts";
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
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";

const tag = randomUUID();
function configuration(workClass: "essential" | "discovery") {
  const c = pipelineConfiguration(tag + "-" + workClass);
  c.outbox = {
    ...c.outbox,
    workClass,
    publisherRole: workClass + "-outbox-pub",
    consumerRole: workClass + "-outbox-sub",
  };
  c.email = {
    ...c.email,
    workClass,
    publisherRole: workClass + "-email-pub",
    consumerRole: workClass + "-email-sub",
  };
  return c;
}
const configs = {
  essential: configuration("essential"),
  discovery: configuration("discovery"),
};
const essential = pipelineProvider(configs.essential),
  discovery = pipelineProvider(configs.discovery);
const all = [essential, discovery],
  runtimes: ReturnType<typeof createNotificationRuntime>[] = [];
let f: RefundFixture;
let unrelated: PoolClient;
const capacityPolicy = offlineEmailCapacityPolicy();
beforeAll(async () => {
  await capacityPolicy.setup();
  await waitForSharedIPBudget({ api: 10, auth: 8, mfa: 4 });
  f = await createRefundFixture();
}, 65000);
beforeEach(async () => {
  unrelated = await pool.connect();
  await unrelated.query("begin");
  // Keep independently running local workers and these intercepted relays from
  // claiming each other's unbound fixture work. Test events are already bound.
  await unrelated.query(
    "select id from private.outbox where queue_scope is null order by id for update",
  );
  await unrelated.query(
    "select id from private.deliveries where channel='email' and email_queue_scope is null order by id for update",
  );
});
afterEach(async () => {
  await unrelated.query("rollback");
  unrelated.release();
});
afterAll(async () => {
  await Promise.all(runtimes.map((r) => r.stop()));
  await cleanupRefundFixture(f, {
    providerProbeScopes: all.flatMap((p) => [
      p.outbox.scope,
      p.email.scope,
      p.feedback.scope,
    ]),
  });
  await capacityPolicy.cleanup();
  await pool.end();
});
function runtime(p: typeof essential, kind: Stage) {
  const r = createNotificationRuntime(p.configuration(kind), p.offline(kind), {
    intervalMs: 10,
  });
  runtimes.push(r);
  return r;
}
async function event(type: string, p = essential) {
  return one(
    pool,
    `insert into private.outbox(event_type,resource_type,resource_id,recipient_ids,actor_id,queue_scope) values($1,'profile',$2,array[$2::uuid],$2,$3) returning *`,
    [type, f.people.requester.id, p.outbox.scope],
  );
}
async function fanout(p: typeof essential) {
  await runtime(p, "outbox-publisher").runOnce();
  await runtime(p, "outbox-consumer").runOnce();
}

it("keeps database classification aligned with every catalog event and defaults unknown events to essential", async () => {
  const names = [...catalog.events.map((e) => e.event_type), "unknown.test"];
  const result = await pool.query(
    "select name,private.notification_work_class(name) class from unnest($1::text[]) name",
    [names],
  );
  for (const row of result.rows)
    expect(row.class).toBe(notificationWorkClass(row.name));
  expect(
    result.rows
      .filter((r) => r.class === "discovery")
      .map((r) => r.name)
      .sort(),
  ).toEqual(
    catalog.events
      .filter((e) => ["DISCOVERY", "OPTIONAL"].includes(e.category))
      .map((e) => e.event_type)
      .sort(),
  );
  const grants = await one(
    pool,
    "select has_function_privilege('pitchside_api','private.notification_work_class(text)','execute') runtime,has_function_privilege('authenticated','private.notification_work_class(text)','execute') browser",
  );
  expect(grants).toEqual({ runtime: true, browser: false });
});
it("requires disjoint class queues, dead-letter queues and eight process roles before creating a lane topology", () => {
  expect(notificationLaneConfigurations(configs)).toHaveLength(8);
  for (const change of ["class", "queue", "dlq", "role", "account"] as const) {
    const bad = structuredClone(configs);
    if (change === "class") delete bad.discovery.outbox.workClass;
    if (change === "queue")
      bad.discovery.outbox.queueName = bad.essential.outbox.queueName;
    if (change === "dlq")
      bad.discovery.outbox.queueName = bad.essential.outbox.queueName + "-dlq";
    if (change === "role")
      bad.discovery.email.consumerRole = bad.essential.email.consumerRole;
    if (change === "account") bad.discovery.email.accountId = "999999999999";
    expect(() => notificationLaneConfigurations(bad)).toThrow();
  }
  const legacy = pipelineConfiguration(tag);
  expect(JSON.parse(outboxQueueSource(legacy.outbox).scope)[0]).toBe(
    "outbox.v1",
  );
  expect(JSON.parse(emailQueueSource(legacy.email).scope)[0]).toBe("email.v1");
  expect(JSON.parse(essential.outbox.scope).at(-1)).toBe("essential");
  expect(JSON.parse(discovery.email.scope).at(-1)).toBe("discovery");
  expect(() =>
    createOutboxSqs(
      configs.essential.outbox,
      "consumer",
      essential.offline("outbox-consumer"),
      configs.discovery.email,
    ),
  ).toThrow("downstream");
});
it("refuses an event put in the wrong class, including an explicit ID claim", async () => {
  const e = await event("review.requested", essential);
  expect(await claimOutboxPublication(essential.outbox, e.id)).toBeNull();
  await pool.query("delete from private.outbox where id=$1", [e.id]);
});
it("commits essential fanout while a discovery event lock remains held", async () => {
  const bulk = await event("review.requested", discovery),
    urgent = await event("auth.session_revoked");
  const lock = await pool.connect();
  try {
    await lock.query("begin");
    await lock.query("select id from private.outbox where id=$1 for update", [
      bulk.id,
    ]);
    await fanout(essential);
    expect(
      (
        await one(pool, "select processed_at from private.outbox where id=$1", [
          urgent.id,
        ])
      ).processed_at,
    ).toBeTruthy();
    expect(
      (
        await one(pool, "select processed_at from private.outbox where id=$1", [
          bulk.id,
        ])
      ).processed_at,
    ).toBeNull();
  } finally {
    await lock.query("rollback");
    lock.release();
  }
  await fanout(discovery);
});
it("cannot bind a delivery to the wrong class even when provider and account scopes match", async () => {
  const e = await event("review.requested", discovery);
  await fanout(discovery);
  const d = await one(
    pool,
    "select d.id from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=$1 and d.channel='email'",
    [e.id],
  );
  expect(await claimEmailPublication(essential.email, d.id)).toBeNull();
});
it("submits essential email while a discovery provider call is stalled, then drains discovery without duplicate sends", async () => {
  // Previous cases left independent queued deliveries. Drain them first.
  for (const p of all)
    for (let i = 0; i < 4; i++) {
      await runtime(p, "email-publisher").runOnce();
      await runtime(p, "email-consumer").runOnce();
    }
  const bulk = await event("review.requested", discovery),
    urgent = await event("auth.session_revoked");
  await fanout(discovery);
  await fanout(essential);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((r) => (entered = r)),
    gate = new Promise<void>((r) => (release = r));
  discovery.options.beforeSend = async () => {
    entered();
    await gate;
  };
  const bulkBefore = discovery.sends.length,
    essentialBefore = essential.sends.length;
  await runtime(discovery, "email-publisher").runOnce();
  const blocked = runtime(discovery, "email-consumer").runOnce();
  try {
    await Promise.race([
      started,
      new Promise((_, reject) =>
        setTimeout(
          () => reject(Error("Discovery send did not reach provider")),
          4000,
        ),
      ),
    ]);
    await runtime(essential, "email-publisher").runOnce();
    await runtime(essential, "email-consumer").runOnce();
    expect(essential.sends.length).toBe(essentialBefore + 1);
    expect(discovery.sends.length).toBe(bulkBefore);
    const accepted = await one(
      pool,
      "select d.status from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=$1 and d.channel='email'",
      [urgent.id],
    );
    expect(accepted.status).toBe("accepted");
  } finally {
    release();
    await blocked;
    delete discovery.options.beforeSend;
  }
  expect(discovery.sends.length).toBe(bulkBefore + 1);
  await runtime(discovery, "email-consumer").runOnce();
  expect(discovery.sends.length).toBe(bulkBefore + 1);
  expect(
    (
      await one(
        pool,
        "select count(*)::int count from public.notifications where event_id=$1",
        [bulk.id],
      )
    ).count,
  ).toBe(1);
}, 15000);
