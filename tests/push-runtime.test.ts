import { beforeAll, afterAll, afterEach, it, expect } from "vitest";
import { randomUUID, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { pool, one, rows } from "../apps/api/src/db.ts";
import { registerDevice } from "../apps/api/src/push-devices.ts";
import {
  planNextPush,
  planPush,
  claimPush,
  expireUnplannedPush,
} from "../apps/api/src/push-delivery.ts";
import { createPushRuntime } from "../apps/api/src/push-runtime.ts";
import { snsPushSource } from "../apps/api/src/sns-push.ts";
import { readAdminQueue } from "../apps/api/src/admin-queues.ts";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
import { deleteLocalCaptures } from "./helpers/local-captures.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import {
  pushRuntimeConfig as config,
  pushRuntimeProvider as provider,
} from "./helpers/push-runtime-provider.ts";
let f: RefundFixture;
const ids: string[] = [],
  runtimes: ReturnType<typeof createPushRuntime>[] = [];
const scope = snsPushSource(config).scope;
beforeAll(async () => {
  f = await createRefundFixture();
  const u = f.people.requester,
    sid = JSON.parse(
      Buffer.from(u.token.split(".")[1], "base64url").toString(),
    ).session_id;
  await pool.query(
    "update public.profiles set notifications=jsonb_set(notifications,'{push}','true') where id=$1",
    [u.id],
  );
  for (const platform of ["android", "ios"] as const)
    await registerDevice(u.id, sid, {
      platform,
      token: randomBytes(80).toString("hex"),
      installation_id: randomUUID(),
      installation_secret: randomBytes(32).toString("hex"),
      permission: "granted",
      intent: "enable",
    });
  await pool.query(`create table private.qa_push_plan_faults(delivery_id uuid primary key);
    create function private.qa_push_plan_fault() returns trigger language plpgsql security definer set search_path='' as $$ begin
    if exists(select 1 from private.qa_push_plan_faults where delivery_id=new.delivery_id)
      and exists(select 1 from private.push_jobs where delivery_id=new.delivery_id)
      then raise exception 'SYNTHETIC_PRIVATE_PLANNING_DIAGNOSTIC';end if;return new;end $$;
    create trigger qa_push_plan_fault before insert on private.push_jobs for each row execute function private.qa_push_plan_fault();`);
});
afterEach(async () => {
  for (const r of runtimes.splice(0)) await r.stop();
});
afterAll(async () => {
  await pool.query(
    `drop trigger if exists qa_push_plan_fault on private.push_jobs; drop function if exists private.qa_push_plan_fault(); drop table if exists private.qa_push_plan_faults;`,
  );
  const captures = new Set<string>();
  for (const d of await rows(
    pool,
    "select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id join private.outbox o on o.id=n.event_id where o.resource_id=any($1::uuid[]) and d.smtp_message_id is not null",
    [ids],
  )) {
    const c = await findLocalCapture(d);
    if (c.outcome === "matched") captures.add(c.capture_id);
  }
  await pool.query(
    "delete from private.deliveries where notification_id in(select n.id from public.notifications n join private.outbox o on o.id=n.event_id where o.resource_id=any($1::uuid[]))",
    [ids],
  );
  await pool.query(
    "delete from public.notifications where event_id in(select id from private.outbox where resource_id=any($1::uuid[]))",
    [ids],
  );
  await pool.query(
    "delete from private.outbox where resource_id=any($1::uuid[])",
    [ids],
  );
  await deleteLocalCaptures([...captures]);
  await pool.query(
    "delete from private.device_tokens where user_id=any($1::uuid[])",
    [[f.people.requester.id, f.people.admin.id]],
  );
  await cleanupRefundFixture(f);
  await pool.end();
});
async function fixture(age = 90, eventType = "preferences.changed") {
  const u = (eventType.startsWith("ops.") ? f.people.admin : f.people.requester)
    .id;
  if (eventType.startsWith("ops.")) {
    const actor = f.people.admin;
    const session = JSON.parse(
      Buffer.from(actor.token.split(".")[1], "base64url").toString(),
    ).session_id;
    await pool.query(
      "update public.profiles set notifications=jsonb_set(notifications,'{push}','true') where id=$1",
      [actor.id],
    );
    for (const platform of ["android", "ios"] as const)
      await registerDevice(actor.id, session, {
        platform,
        token: randomBytes(80).toString("hex"),
        installation_id: randomUUID(),
        installation_secret: randomBytes(32).toString("hex"),
        permission: "granted",
        intent: "enable",
      });
  }
  const e = await one(
    pool,
    "insert into private.outbox(event_type,resource_type,resource_id,recipient_ids,processed_at,created_at) values($1,'profile',$2,$3,now(),clock_timestamp()-make_interval(secs=>$4)) returning id",
    [eventType, u, [u], age],
  );
  const n = await one(
    pool,
    "insert into public.notifications(event_id,user_id,title,body,href,category) values($1,$2,'Push runtime QA','Synthetic local fixture','/profile','SECURITY') returning id",
    [e.id, u],
  );
  const d = await one(
    pool,
    "insert into private.deliveries(notification_id,user_id,channel,status) values($1,$2,'push','unsupported') returning *",
    [n.id, u],
  );
  ids.push(d.id);
  return d;
}
async function isolated<T>(keep: string[], action: () => Promise<T>) {
  const db = await pool.connect();
  try {
    await db.query("begin");
    await db.query(
      "select id from private.deliveries where channel='push' and not(id=any($1::uuid[])) for update",
      [keep],
    );
    return await action();
  } finally {
    await db.query("rollback");
    db.release();
  }
}
const parent = (id: string) =>
  one(pool, "select * from private.deliveries where id=$1", [id]);
const receipt = (id: string) =>
  one(pool, "select * from private.push_plan_failures where delivery_id=$1", [
    id,
  ]);
const fault = (id: string) =>
  pool.query("insert into private.qa_push_plan_faults values($1)", [id]);
const due = (id: string) =>
  pool.query(
    "update private.push_plan_failures set next_attempt_at=clock_timestamp()-interval '1 second' where delivery_id=$1",
    [id],
  );

it("keeps essential push planning and dispatch separate from older discovery jobs", async () => {
  const bulk = await fixture(120, "review.requested"),
    essential = await fixture(60, "auth.session_revoked");
  await isolated([bulk.id, essential.id], async () => {
    expect((await planNextPush(scope, "essential"))?.deliveryId).toBe(
      essential.id,
    );
    expect((await parent(bulk.id)).status).toBe("unsupported");
    expect((await planNextPush(scope, "discovery"))?.deliveryId).toBe(bulk.id);
    const bulkJob = await one(
      pool,
      "select id from private.push_jobs where delivery_id=$1 order by id limit 1",
      [bulk.id],
    );
    expect(await claimPush(scope, bulkJob.id, "essential")).toBeUndefined();
    const claim = await claimPush(scope, undefined, "essential");
    expect(claim).toBeTruthy();
    expect(
      (
        await one(
          pool,
          "select delivery_id from private.push_jobs where id=$1",
          [claim!.jobId],
        )
      ).delivery_id,
    ).toBe(essential.id);
    const p = provider(),
      r = createPushRuntime(config, p.offline, { workClass: "essential" });
    runtimes.push(r);
    await r.runOnce();
    await r.runOnce();
    expect(p.publications).toHaveLength(1);
    expect(p.publications[0].notificationId).toBe(essential.notification_id);
    expect(
      (
        await one(
          pool,
          "select count(*)::int n from private.push_jobs where delivery_id=$1 and status='queued'",
          [bulk.id],
        )
      ).n,
    ).toBe(2);
  });
});
function runtime(
  p = provider(),
  options: Parameters<typeof createPushRuntime>[2] = {},
) {
  const r = createPushRuntime(config, p.offline, options);
  runtimes.push(r);
  return r;
}
it("isolates partial planning failure, records only fixed diagnostics and lets a healthy parent progress", async () => {
  const bad = await fixture(120),
    good = await fixture();
  await fault(bad.id);
  await isolated([bad.id, good.id], async () => {
    expect(await planNextPush(scope)).toMatchObject({
      deliveryId: bad.id,
      jobs: [],
      outcome: "retrying",
    });
    expect(
      await rows(
        pool,
        "select id from private.push_jobs where delivery_id=$1",
        [bad.id],
      ),
    ).toHaveLength(0);
    expect(await parent(bad.id)).toMatchObject({
      status: "unsupported",
      error: "PUSH_PLANNING_RETRY",
      attempts: 1,
    });
    const r = await receipt(bad.id);
    expect(r.attempts).toBe(1);
    expect(
      new Date(r.next_attempt_at).getTime() - new Date(r.created_at).getTime(),
    ).toBeGreaterThan(4900);
    expect(JSON.stringify(r)).not.toContain("DIAGNOSTIC");
    expect(await planNextPush(scope)).toMatchObject({
      deliveryId: good.id,
      outcome: "planned",
    });
    expect([bad.id, good.id]).not.toContain(
      (await planNextPush(scope))?.deliveryId,
    );
  });
});
it("exhausts six planning attempts with bounded backoff and one admin incident", async () => {
  const d = await fixture();
  await fault(d.id);
  await isolated([d.id], async () => {
    for (let i = 1; i <= 6; i++) {
      if (i > 1) await due(d.id);
      expect((await planNextPush(scope))!.outcome).toBe(
        i === 6 ? "failed" : "retrying",
      );
      const r = await receipt(d.id);
      expect(r.attempts).toBe(i);
      const seconds =
        (new Date(r.next_attempt_at).getTime() -
          new Date(i === 1 ? r.created_at : r.updated_at).getTime()) /
        1000;
      expect(seconds).toBeCloseTo(Math.min(60, 5 * 2 ** (i - 1)), 1);
    }
    expect((await planNextPush(scope))?.deliveryId).not.toBe(d.id);
  });
  expect(await parent(d.id)).toMatchObject({
    status: "failed",
    error: "PUSH_PLANNING_FAILED",
    attempts: 6,
  });
  expect(
    await rows(
      pool,
      "select id from private.outbox where event_type='ops.delivery_dead_letter' and resource_id=$1",
      [d.id],
    ),
  ).toHaveLength(1);
});
it("resumes after a transient planner fault without extending the deadline", async () => {
  const d = await fixture();
  await fault(d.id);
  await isolated([d.id], async () => {
    await planNextPush(scope);
    await pool.query(
      "delete from private.qa_push_plan_faults where delivery_id=$1",
      [d.id],
    );
    await due(d.id);
    const result = await planNextPush(scope);
    expect(result!.jobs).toHaveLength(2);
    expect(result!.outcome).toBe("planned");
    expect((await planNextPush(scope))?.deliveryId).not.toBe(d.id);
  });
  expect(await parent(d.id)).toMatchObject({
    status: "queued",
    error: null,
    attempts: 0,
    push_expires_at: d.push_expires_at,
  });
  expect((await receipt(d.id)).attempts).toBe(1);
});
it("concurrent planners hold a failing parent once", async () => {
  const d = await fixture();
  await fault(d.id);
  await isolated([d.id], async () => {
    const results = await Promise.all([
      planNextPush(scope),
      planNextPush(scope),
    ]);
    expect(results.filter((r) => r?.deliveryId === d.id)).toHaveLength(1);
  });
  expect((await receipt(d.id)).attempts).toBe(1);
});
it("expires a backed-off parent without waiting for its retry time", async () => {
  const d = await fixture(298);
  await fault(d.id);
  await isolated([d.id], async () => {
    await planNextPush(scope);
    await pool.query(
      "select pg_sleep(greatest(0,extract(epoch from $1::timestamptz-clock_timestamp())+0.03))",
      [d.push_expires_at],
    );
    // Independently running local fan-out may create new admin intents during
    // the wait; the expired fixture must never be selected again.
    expect((await planNextPush(scope))?.deliveryId).not.toBe(d.id);
    expect(await expireUnplannedPush()).toBeGreaterThanOrEqual(1);
  });
  expect(await parent(d.id)).toMatchObject({
    status: "suppressed",
    error: "PUSH_EXPIRED",
  });
  expect((await receipt(d.id)).attempts).toBe(1);
});
it("does not recursively alert for a failed operations notification", async () => {
  const d = await fixture(90, "ops.provider_outage");
  await fault(d.id);
  // Operations alerts require a current administrator, even with SECURITY category.
  await isolated([d.id], async () => {
    for (let i = 0; i < 6; i++) {
      if (i) await due(d.id);
      await planNextPush(scope);
    }
  });
  expect(await parent(d.id)).toMatchObject({ error: "PUSH_PLANNING_FAILED" });
  expect(
    await rows(pool, "select id from private.outbox where resource_id=$1", [
      d.id,
    ]),
  ).toHaveLength(0);
});
it("surfaces retry and terminal failure in the safe administrator attention queue", async () => {
  const d = await fixture();
  await fault(d.id);
  await isolated([d.id], () => planNextPush(scope));
  const q = await readAdminQueue("deliveries", {
    filter: "attention",
    q: d.id,
  });
  expect(q.items).toHaveLength(1);
  expect(q.items[0]).toMatchObject({
    error: "PUSH_PLANNING_RETRY",
    attempts: 1,
  });
  expect(JSON.stringify(q)).not.toMatch(
    /SYNTHETIC_PRIVATE|token_hash|installation_secret/,
  );
  const url = `http://127.0.0.1:4100/api/v1/admin/queues/deliveries?q=${d.id}&filter=attention`;
  for (const who of ["requester", "practitioner", "password", "admin"]) {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${f.people[who].token}` },
    });
    expect(response.status).toBe(who === "admin" ? 200 : 403);
    if (who === "admin")
      expect((await response.json()).items[0]).toMatchObject({
        id: d.id,
        error: "PUSH_PLANNING_RETRY",
      });
  }
  await isolated([d.id], async () => {
    for (let i = 1; i < 6; i++) {
      await due(d.id);
      await planNextPush(scope);
    }
  });
  expect(
    (await readAdminQueue("deliveries", { filter: "attention", q: d.id }))
      .items[0],
  ).toMatchObject({
    status: "failed",
    error: "PUSH_PLANNING_FAILED",
    attempts: 6,
  });
});
it("keeps planning receipts private and limits runtime privileges", async () => {
  const grants = await one(
    pool,
    `select has_table_privilege('pitchside_api','private.push_plan_failures','SELECT,INSERT,UPDATE') runtime,
    has_table_privilege('pitchside_api','private.push_plan_failures','DELETE') can_delete,
    has_table_privilege('anon','private.push_plan_failures','SELECT') anon,
    has_table_privilege('authenticated','private.push_plan_failures','SELECT') authenticated`,
  );
  expect(grants).toEqual({
    runtime: true,
    can_delete: false,
    anon: false,
    authenticated: false,
  });
});
it("rejects live local activation and invalid intervals before constructing SDK clients", () => {
  expect(() => createPushRuntime(config)).toThrow();
  const p = provider();
  expect(() =>
    createPushRuntime(config, p.offline, { intervalMs: 0 }),
  ).toThrow();
  expect(p.calls).toHaveLength(0);
  expect(p.destroyed).toBe(0);
});
it("runs all four supervised tasks with the actual restricted database role and SDK", async () => {
  const d = await fixture();
  await isolated([d.id], async () => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PITCHSIDE_DB_CONTEXT: "runtime",
    };
    delete env.DATABASE_URL;
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["--import", "tsx", "tests/helpers/push-runtime-child.ts"],
      { env, timeout: 15000 },
    );
    const result = JSON.parse(stdout.trim());
    expect(result.role).toBe("pitchside_api");
    expect(result.publishes).toBe(2);
    expect(result.destroyed).toBeGreaterThan(0);
    expect(result.snapshot.phase).toBe("stopped");
    expect(result.snapshot.tasks).toHaveLength(4);
    expect(
      result.snapshot.tasks.every(
        (t: any) => t.completed === 2 && t.failed === 0,
      ),
    ).toBe(true);
  });
  expect(await parent(d.id)).toMatchObject({ status: "accepted" });
}, 20000);
it("the restricted runtime records a planner failure and still dispatches healthy work", async () => {
  const bad = await fixture(120),
    good = await fixture();
  await fault(bad.id);
  await isolated([bad.id, good.id], async () => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PITCHSIDE_DB_CONTEXT: "runtime",
    };
    delete env.DATABASE_URL;
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["--import", "tsx", "tests/helpers/push-runtime-child.ts"],
      { env, timeout: 15000 },
    );
    const result = JSON.parse(stdout.trim());
    expect(result.role).toBe("pitchside_api");
    expect(result.publishes).toBe(1);
    expect(result.snapshot.tasks.every((t: any) => t.failed === 0)).toBe(true);
  });
  expect(await parent(bad.id)).toMatchObject({
    status: "unsupported",
    error: "PUSH_PLANNING_RETRY",
    attempts: 1,
  });
  expect((await receipt(bad.id)).attempts).toBe(1);
  expect(
    await rows(pool, "select id from private.push_jobs where delivery_id=$1", [
      good.id,
    ]),
  ).toHaveLength(2);
}, 20000);
it("two runtime instances publish each device once and preserve ambiguous outcomes", async () => {
  const d = await fixture(),
    p = provider({ network: true }),
    a = runtime(p),
    b = runtime(p);
  await isolated([d.id], async () => {
    await Promise.all([a.runOnce(), b.runOnce()]);
    await Promise.all([a.runOnce(), b.runOnce()]);
    await a.runOnce();
  });
  // Ambiguous dispatch can also create fresh administrator incident notices.
  // Bind the assertion to this parent rather than counting unrelated pushes.
  const publications = p.publications.filter(
    (p) => p.notificationId === d.notification_id,
  );
  expect(publications).toHaveLength(2);
  expect(new Set(publications.map((p) => p.target)).size).toBe(2);
  expect(await parent(d.id)).toMatchObject({
    status: "ambiguous",
    error: "PUSH_ACCEPTANCE_UNCERTAIN",
  });
  expect(
    await rows(
      pool,
      "select id from private.push_attempts where job_id in(select id from private.push_jobs where delivery_id=$1)",
      [d.id],
    ),
  ).toHaveLength(2);
});
it("recovers an expired pre-publish claim and dispatches it through the runtime", async () => {
  const d = await fixture();
  const jobs = await planPush(d.id, scope),
    claimed = await claimPush(scope, jobs[0]);
  expect(claimed).toBeTruthy();
  await pool.query(
    "update private.push_jobs set lease_expires_at=clock_timestamp()-interval '1 second' where id=$1",
    [jobs[0]],
  );
  const p = provider(),
    r = runtime(p);
  await isolated([d.id], async () => {
    await r.runOnce();
    await r.runOnce();
  });
  expect(await parent(d.id)).toMatchObject({ status: "accepted" });
  expect(p.calls.filter((c) => c === "Publish")).toHaveLength(2);
});
it("continuous shutdown drains an in-flight SDK publish before closing clients", async () => {
  const d = await fixture();
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>((r) => (release = r)),
    publishing = new Promise<void>((r) => (started = r));
  const p = provider({
      publish: async () => {
        started();
        await gate;
      },
    }),
    r = runtime(p, { intervalMs: 10 });
  await isolated([d.id], async () => {
    try {
      r.start({ immediate: true });
      await publishing;
      const stopped = r.stop();
      expect(r.stop()).toBe(stopped);
      await delay(30);
      expect(p.destroyed).toBe(0);
      expect(r.snapshot().phase).toBe("stopping");
      release();
      await stopped;
      expect(p.destroyed).toBeGreaterThan(0);
      expect(r.snapshot().phase).toBe("stopped");
      const count = p.calls.length;
      await delay(30);
      await r.runOnce();
      expect(p.calls).toHaveLength(count);
      expect(() => r.start()).toThrow();
    } finally {
      release();
      await r.stop();
    }
  });
});
