import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import { parse } from "dotenv";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import {
  beginWorkerCycle,
  finishWorkerCycle,
  monitorWorkerHealth,
  observeWorkerTask,
} from "../apps/api/src/worker-health.ts";
import {
  describeWorkerFailure,
  withWorkerStage,
} from "../apps/api/src/worker-failure.ts";
import { localWorkerIntervals } from "../packages/contracts/src/worker-health.ts";
import {
  incidentContext,
  remindIncident,
} from "../apps/api/src/operational-incidents.ts";
import { incidentPresentation } from "../packages/contracts/src/incident-presentation.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
const runtime = runtimePool();
let f: RefundFixture;
const scopes: string[] = [],
  children: ChildProcess[] = [];
const scope = () => {
  const s = `test-worker-${randomUUID()}`;
  scopes.push(s);
  return s;
};
beforeAll(async () => {
  f = await createRefundFixture();
});
afterAll(async () => {
  for (const c of children)
    if (c.exitCode === null && c.signalCode === null) {
      const done = new Promise((r) => c.once("exit", r));
      c.kill("SIGKILL");
      await done;
    }
  const incidents = await rows(
    pool,
    "select id from private.operational_incidents where kind='ops.worker_unhealthy' and split_part(source_key,':',2)=any($1::text[])",
    [scopes],
  );
  if (f)
    await cleanupRefundFixture(f, { resources: incidents.map((x) => x.id) });
  await pool.query(
    "delete from private.operational_incidents where id=any($1::uuid[])",
    [incidents.map((x) => x.id)],
  );
  await pool.query(
    "delete from private.worker_health where scope=any($1::text[])",
    [scopes],
  );
  await runtime.end();
  await pool.end();
});
const health = (s: string) =>
  one(
    pool,
    "select * from private.worker_health where scope=$1 and task='scheduling'",
    [s],
  );
const incident = (s: string) =>
  one(
    pool,
    "select * from private.operational_incidents where kind='ops.worker_unhealthy' and source_key=$1",
    [`worker:${s}:scheduling`],
  );
const events = (id: string, type: string) =>
  rows(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type=$2",
    [id, type],
  );
const failure = () =>
  describeWorkerFailure(
    Object.assign(Error("PRIVATE credentials and SQL"), { code: "40P01" }),
  );
const fail = async (s: string) =>
  finishWorkerCycle(await beginWorkerCycle("scheduling", s), failure());
const success = async (s: string) =>
  finishWorkerCycle(await beginWorkerCycle("scheduling", s), null);
async function age(s: string) {
  await pool.query(
    "update private.worker_health set success_due_at=clock_timestamp()-interval '1 second' where scope=$1",
    [s],
  );
}
const env = () => ({
  ...process.env,
  ...parse(fs.readFileSync(".env.local")),
  PITCHSIDE_DB_CONTEXT: "runtime",
});
async function child(s: string, mode: "success" | "monitor") {
  const r = await promisify(execFile)(
    process.execPath,
    ["--import", "tsx", "tests/helpers/worker-health-child.ts", s, mode],
    { env: env(), timeout: 15000 },
  );
  expect(JSON.parse(r.stdout).tasks.every((t: any) => t.failed === 0)).toBe(
    true,
  );
  return r;
}
it("seeds every required local task independently of startup with matching cadence and restricted visibility", async () => {
  const expected = await rows(
    pool,
    "select task,interval_ms from private.worker_health where scope='local-background' order by task",
  );
  expect(
    Object.fromEntries(expected.map((x) => [x.task, x.interval_ms])),
  ).toEqual(localWorkerIntervals);
  await expect(
    transaction(async (db) => {
      await db.query("set local role authenticated");
      await db.query("select * from private.worker_health");
    }),
  ).rejects.toMatchObject({ code: "42501" });
});
it("persists a bank payout worker incident and recovers it after a successful observed cycle", async () => {
  const s = scope();
  for (let i = 0; i < 3; i++)
    await finishWorkerCycle(
      await beginWorkerCycle("bank-payout-sync", s),
      failure(),
    );
  const sourceKey = `worker:${s}:bank-payout-sync`;
  const readIncident = () =>
    one(
      pool,
      "select * from private.operational_incidents where source_key=$1",
      [sourceKey],
    );
  const opened = await readIncident();
  expect(opened).toMatchObject({
    status: "open",
    worker_task: "bank-payout-sync",
  });
  const event = (await events(opened.id, "ops.worker_unhealthy"))[0];
  expect(
    (await waitForNotificationCapture(event.id, f.people.admin.id)).delivery,
  ).toBeTruthy();
  await finishWorkerCycle(await beginWorkerCycle("bank-payout-sync", s), null);
  expect(await readIncident()).toMatchObject({
    status: "recovered",
    worker_task: "bank-payout-sync",
  });
});
it("opens once after three failed cycles, captures admin email/reminder, acknowledges and recovers only on success", async () => {
  const s = scope();
  await fail(s);
  await fail(s);
  expect(await incident(s)).toBeUndefined();
  await fail(s);
  const row = await incident(s);
  expect(row).toMatchObject({
    status: "open",
    worker_task: "scheduling",
    worker_problem: "repeated_failure",
    worker_failure_category: "database_deadlock",
  });
  const opened = (await events(row.id, "ops.worker_unhealthy"))[0];
  expect(
    (await waitForNotificationCapture(opened.id, f.people.admin.id)).delivery
      .body,
  ).toContain("Repeated failures");
  await fail(s);
  await Promise.all([monitorWorkerHealth(s), monitorWorkerHealth(s)]);
  expect(await events(row.id, "ops.worker_unhealthy")).toHaveLength(1);
  await pool.query(
    "update private.operational_incidents set acknowledgement_due_at=clock_timestamp()-interval '1 second' where id=$1",
    [row.id],
  );
  await transaction((db) => remindIncident(db, row.id));
  await waitForNotificationCapture(
    (await events(row.id, "ops.urgent_notice_unacknowledged"))[0].id,
    f.people.admin.id,
  );
  const response = await fetch(
    `http://127.0.0.1:4100/api/v1/admin/incidents/${row.id}/acknowledge`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${f.people.admin.token}`,
      },
      body: JSON.stringify({
        revision: row.revision,
        reason: "Reviewing synthetic worker failure",
      }),
    },
  );
  expect(response.status).toBe(200);
  await monitorWorkerHealth(s);
  expect((await incident(s)).status).toBe("acknowledged");
  await success(s);
  expect(await incident(s)).toMatchObject({
    status: "recovered",
    worker_problem: "healthy",
    worker_failure_category: null,
  });
  expect(await incidentContext(pool, opened, f.people.admin.id)).toBeNull();
  const recovered = await waitForNotificationCapture(
    (await events(row.id, "ops.incident_recovered"))[0].id,
    f.people.admin.id,
  );
  expect(recovered.delivery.body).toContain(
    "does not confirm individual bookings or message delivery",
  );
  expect(recovered.delivery.href).toBe("/admin?tab=incidents&filter=recovered");
  await fail(s);
  await fail(s);
  await fail(s);
  expect(await incident(s)).toMatchObject({ status: "open", cycle: 2 });
}, 30000);
it("starting cycles and polling cannot extend a missed-success deadline or clear its incident", async () => {
  const s = scope();
  await fail(s);
  await age(s);
  const before = await health(s);
  await monitorWorkerHealth(s);
  expect((await incident(s)).worker_problem).toBe("missing_success");
  const pending = await beginWorkerCycle("scheduling", s);
  expect((await health(s)).success_due_at).toEqual(before.success_due_at);
  await finishWorkerCycle(pending, failure()); // below threshold, still overdue
  await monitorWorkerHealth(s);
  expect((await incident(s)).status).toBe("open");
  // Even a future deadline alone is not authoritative recovery.
  await pool.query(
    "update private.worker_health set success_due_at=clock_timestamp()+interval '1 hour' where scope=$1",
    [s],
  );
  await monitorWorkerHealth(s);
  expect((await incident(s)).status).toBe("open");
  await success(s);
  expect((await incident(s)).status).toBe("recovered");
});
it("detects an expected task that never started and protects policy snapshots from the runtime role", async () => {
  const s = scope();
  await pool.query(
    `insert into private.worker_health(scope,task,interval_ms,grace_seconds,failure_threshold,policy_version,success_due_at)
    values($1,'scheduling',2500,120,3,'synthetic-never-started',clock_timestamp()-interval '1 second')`,
    [s],
  );
  await monitorWorkerHealth(s);
  expect(await incident(s)).toMatchObject({
    status: "open",
    worker_problem: "missing_success",
    worker_failure_category: null,
  });
  expect(await health(s)).toMatchObject({
    last_started_at: null,
    last_success_at: null,
    started_revision: "0",
  });
  expect(
    (await runtime.query("select current_user as role")).rows[0].role,
  ).toBe("pitchside_api");
  expect(
    (
      await runtime.query(
        "select * from private.worker_health where scope=$1",
        [s],
      )
    ).rowCount,
  ).toBe(1);
  for (const sql of [
    "update private.worker_health set failure_threshold=99 where scope=$1",
    "update private.worker_health set scope='local-background' where scope=$1",
    "delete from private.worker_health where scope=$1",
  ])
    await expect(runtime.query(sql, [s])).rejects.toMatchObject({
      code: "42501",
    });
  await success(s);
  expect((await incident(s)).status).toBe("recovered");
});
it.each([true, false])(
  "fences a delayed older completion across concurrent workers; older failure=%s",
  async (olderFails) => {
    const s = scope(),
      older = await beginWorkerCycle("scheduling", s),
      newer = await beginWorkerCycle("scheduling", s);
    await finishWorkerCycle(newer, olderFails ? null : failure());
    const current = await health(s);
    expect(await finishWorkerCycle(older, olderFails ? failure() : null)).toBe(
      false,
    );
    expect((await health(s)).completed_revision).toBe(
      current.completed_revision,
    );
    expect((await health(s)).consecutive_failures).toBe(olderFails ? 0 : 1);
    expect(await finishWorkerCycle(newer, null)).toBe(false);
    expect(
      await finishWorkerCycle({ ...newer, revision: newer.revision + 1 }, null),
    ).toBe(false);
  },
);
it("retains target policy and deadlines across new starts rather than silently adopting changed defaults", async () => {
  const s = scope();
  await beginWorkerCycle("scheduling", s);
  await pool.query(
    "update private.worker_health set failure_threshold=2,grace_seconds=90,policy_version='synthetic-snapshot' where scope=$1",
    [s],
  );
  await fail(s);
  expect(await incident(s)).toBeUndefined();
  await fail(s);
  expect((await incident(s)).status).toBe("open");
  await success(s);
  const row = await health(s);
  expect(row.policy_version).toBe("synthetic-snapshot");
  expect(
    row.success_due_at.getTime() - row.last_success_at.getTime(),
  ).toBeGreaterThanOrEqual(92500);
  expect(
    row.success_due_at.getTime() - row.last_success_at.getTime(),
  ).toBeLessThan(92600);
});
it("preserves exact task result/error and executes once if observation acquisition or storage fails", async () => {
  const s = scope(),
    report = vi.spyOn(console, "error").mockImplementation(() => {});
  const accepted = { id: "synthetic-accepted" },
    original = Error("PRIVATE operation failure");
  try {
    for (const throws of [false, true]) {
      let calls = 0;
      const connect = vi
        .spyOn(pool, "connect")
        .mockRejectedValueOnce(Error("PRIVATE observer unavailable"));
      const task = observeWorkerTask(
        {
          name: "scheduling",
          intervalMs: 2500,
          run: async () => {
            calls++;
            if (throws) throw original;
            return accepted;
          },
        },
        s,
      );
      if (throws) await expect(task.run()).rejects.toBe(original);
      else expect(await task.run()).toBe(accepted);
      expect(calls).toBe(1);
      connect.mockRestore();
    }
    for (const throws of [false, true]) {
      let calls = 0;
      const connect = vi.spyOn(pool, "connect");
      const task = observeWorkerTask(
        {
          name: "scheduling",
          intervalMs: 2500,
          run: async () => {
            calls++;
            connect.mockRejectedValueOnce(
              Error("PRIVATE completion storage unavailable"),
            );
            if (throws) throw original;
            return accepted;
          },
        },
        s,
      );
      if (throws) await expect(task.run()).rejects.toBe(original);
      else expect(await task.run()).toBe(accepted);
      expect(calls).toBe(1);
      connect.mockRestore();
    }
    expect(report).toHaveBeenCalledTimes(4);
    expect((await health(s)).completed_revision).toBe("0");
    expect(JSON.stringify(report.mock.calls)).not.toContain("PRIVATE");
  } finally {
    vi.restoreAllMocks();
  }
});
it("bounds observer lock contention without preventing or retrying the task", async () => {
  const s = scope();
  await success(s);
  const lock = await pool.connect();
  const report = vi.spyOn(console, "error").mockImplementation(() => {});
  let count = 0;
  try {
    await lock.query("begin");
    await lock.query(
      "select * from private.worker_health where scope=$1 for update",
      [s],
    );
    const start = Date.now();
    const result = await observeWorkerTask(
      {
        name: "scheduling",
        intervalMs: 2500,
        run: async () => {
          count++;
          return "accepted";
        },
      },
      s,
    ).run();
    expect(result).toBe("accepted");
    expect(count).toBe(1);
    expect(Date.now() - start).toBeLessThan(5000);
    expect(report).toHaveBeenCalledWith(
      "Worker health observation unavailable",
    );
  } finally {
    await lock.query("rollback");
    lock.release();
    report.mockRestore();
  }
});
it("detects an actually killed restricted worker from another process and recovers after a fresh successful process", async () => {
  const s = scope();
  const c = spawn(
    process.execPath,
    ["--import", "tsx", "tests/helpers/worker-health-child.ts", s, "hang"],
    { env: env(), stdio: ["ignore", "pipe", "pipe", "ipc"] },
  );
  children.push(c);
  await new Promise<void>((resolve, reject) => {
    c.on("message", (m) => {
      if (m === "entered") resolve();
    });
    c.on("error", reject);
    c.on("exit", () =>
      reject(Error("Worker exited before starting its cycle")),
    );
  });
  expect((await health(s)).last_started_at).toBeTruthy();
  const exited = new Promise((r) => c.once("exit", r));
  c.kill("SIGKILL");
  await exited;
  await age(s);
  await child(s, "monitor");
  const opened = await incident(s);
  expect(opened).toMatchObject({
    status: "open",
    worker_problem: "missing_success",
  });
  const e = (await events(opened.id, "ops.worker_unhealthy"))[0];
  // Observe stored delivery and exact Mailpit evidence without driving a worker
  // from this test process. The separate monitor includes a fallback dispatcher.
  await expect
    .poll(
      async () => {
        const delivery = await one(
          pool,
          `select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id
      where n.event_id=$1 and n.user_id=$2 and d.channel='email' and d.delivery_role='primary'`,
          [e.id, f.people.admin.id],
        );
        return delivery?.status === "accepted"
          ? (await findLocalCapture(delivery)).outcome
          : "pending";
      },
      { timeout: 10000, interval: 100 },
    )
    .toBe("matched");
  await child(s, "monitor");
  expect(await events(opened.id, "ops.worker_unhealthy")).toHaveLength(1);
  expect((await health(s)).last_success_at).toBeNull();
  await child(s, "success");
  expect((await incident(s)).status).toBe("recovered");
}, 30000);
it("projects safe worker diagnostics only to MFA administrators and denies worker identity mutation", async () => {
  const s = scope();
  let error: unknown;
  try {
    await withWorkerStage("booking-notices", async () => {
      throw Object.assign(Error("PRIVATE"), { code: "40P01" });
    });
  } catch (e) {
    error = e;
  }
  for (let n = 0; n < 3; n++)
    await finishWorkerCycle(
      await beginWorkerCycle("scheduling", s),
      describeWorkerFailure(error),
    );
  const row = await incident(s);
  for (const role of ["requester", "practitioner", "password"]) {
    const r = await fetch(
      `http://127.0.0.1:4100/api/v1/admin/queues/incidents?q=${row.id}`,
      { headers: { Authorization: `Bearer ${f.people[role].token}` } },
    );
    expect(r.status).toBe(403);
  }
  const response = await fetch(
    `http://127.0.0.1:4100/api/v1/admin/queues/incidents?q=${row.id}`,
    { headers: { Authorization: `Bearer ${f.people.admin.token}` } },
  );
  expect(response.status).toBe(200);
  const view = (await response.json()).items[0];
  expect(view).toMatchObject({
    worker_task: "scheduling",
    worker_failure_stage: "booking-notices",
    worker_failure_category: "database_deadlock",
  });
  expect(incidentPresentation(view).detail).toContain("booking notices");
  expect(JSON.stringify(view)).not.toMatch(
    /PRIVATE|test-worker|source_key|source_revision/,
  );
  await expect(
    pool.query(
      "update private.operational_incidents set worker_task='notifications' where id=$1",
      [row.id],
    ),
  ).rejects.toMatchObject({ code: "23514" });
});
