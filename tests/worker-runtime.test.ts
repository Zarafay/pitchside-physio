import { it, expect, afterAll } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { pool, rows } from "../apps/api/src/db.ts";
import { localWorkerTasks } from "../packages/contracts/src/worker-health.ts";
afterAll(() => pool.end());
it("the real restricted worker daemon drains database-blocked work on SIGTERM", async () => {
  const db = await pool.connect();
  let child: ChildProcess | undefined;
  let released = false;
  try {
    await db.query("begin");
    await db.query("set local lock_timeout='5s'");
    await db.query("lock table private.outbox in access exclusive mode");
    const before = (
      await rows(
        db,
        "select pid from pg_stat_activity where application_name='pitchside-runtime'",
      )
    ).map((r) => r.pid);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PITCHSIDE_DB_CONTEXT: "runtime",
    };
    delete env.DATABASE_URL;
    child = spawn(
      process.execPath,
      ["--import", "tsx", "apps/api/src/worker.ts", "--watch"],
      { env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let output = "";
    child.stdout!.on("data", (d) => (output += d));
    child.stderr!.on("data", (d) => (output += d));
    const exited = new Promise<number | null>((resolve) =>
      child!.on("exit", (code) => resolve(code)),
    );
    let blocked = false;
    for (let i = 0; i < 100; i++) {
      const locks = await rows(
        pool,
        "select pid from pg_stat_activity where application_name='pitchside-runtime' and usename='pitchside_api' and wait_event_type='Lock' and not(pid=any($1::int[]))",
        [before],
      );
      if (locks.length) {
        blocked = true;
        break;
      }
      await delay(50);
    }
    expect(output).toContain("local workers running");
    expect(blocked).toBe(true);
    child.kill("SIGTERM");
    await delay(200);
    expect(child.exitCode).toBeNull();
    await db.query("rollback");
    released = true;
    expect(await exited).toBe(0);
    expect(output).not.toContain("shutdown incomplete");
  } finally {
    if (!released) await db.query("rollback");
    db.release();
    if (child && child.exitCode === null) {
      child.kill("SIGKILL");
      await new Promise((r) => child!.once("exit", r));
    }
  }
}, 15000);
it("the running API reports local worker mode and useful bounded cycle evidence", async () => {
  let data: any;
  // A watched API may just have restarted. Verify actual completed cycles,
  // allowing the documented 2.5-second cadence rather than assuming a warm process.
  await expect
    .poll(
      async () => {
        const response = await fetch("http://127.0.0.1:4100/api/health");
        expect(response.status).toBe(200);
        data = await response.json();
        if (data.workers.mode === "external")
          return data.workers.observation === "external-unobserved";
        return [
          "email-identity-maintenance",
          "notifications",
          "transfer-dispatch",
          "bank-payout-sync",
          "bank-payout-discovery",
        ].every(
          (name) =>
            data.workers.observation.tasks.find((t: any) => t.name === name)
              ?.completed > 0,
        );
      },
      { timeout: 10000, interval: 100 },
    )
    .toBe(true);
  expect(data.workers.mode).toBe(process.env.LOCAL_WORKER_MODE ?? "embedded");
  if (data.workers.mode === "embedded") {
    expect(data.workers.observation.phase).toBe("running");
    expect(data.workers.observation.tasks.length).toBe(localWorkerTasks.length);
  } else expect(data.workers.observation).toBe("external-unobserved");
  // In-memory completion alone cannot prove the durable monitor accepted a
  // newly added task. Check every expected target with the running database.
  await expect
    .poll(
      async () => {
        const healthy = await rows(
          pool,
          `select task from private.worker_health
      where scope='local-background' and last_success_at is not null
      and consecutive_failures=0 and success_due_at>clock_timestamp()`,
        );
        return localWorkerTasks.filter(
          (task) => !healthy.some((row) => row.task === task),
        );
      },
      { timeout: 10000, interval: 100 },
    )
    .toEqual([]);
  if (data.workers.mode === "embedded") {
    expect(
      data.workers.observation.tasks.find(
        (t: any) => t.name === "email-identity-maintenance",
      ).completed,
    ).toBeGreaterThan(0);
    const notification = data.workers.observation.tasks.find(
      (t: any) => t.name === "notifications",
    );
    expect(notification.completed).toBeGreaterThan(0);
    for (const task of data.workers.observation.tasks)
      expect(task).toHaveProperty("lastFailure");
  } else {
    const tasks = ["notifications", "notifications-discovery"];
    const before = await rows(
      pool,
      "select task,completed_revision from private.worker_health where scope='local-background' and task=any($1::text[])",
      [tasks],
    );
    await expect
      .poll(
        async () => {
          const current = await rows(
            pool,
            "select task,completed_revision from private.worker_health where scope='local-background' and task=any($1::text[])",
            [tasks],
          );
          return tasks.every(
            (task) =>
              Number(current.find((r) => r.task === task)?.completed_revision) >
              Number(before.find((r) => r.task === task)?.completed_revision),
          );
        },
        { timeout: 10000, interval: 100 },
      )
      .toBe(true);
  }
  expect(JSON.stringify(data.workers)).not.toMatch(
    /postgres:|smtp:|secret|token|recipient/i,
  );
});
