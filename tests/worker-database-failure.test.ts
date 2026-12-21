import { beforeAll, afterAll, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import fs from "node:fs";
import { parse } from "dotenv";
import { assertRuntimeRole } from "../apps/api/src/db-role.ts";
import { assertProjectDatabase } from "../apps/api/src/db-identity.ts";
import { createWorkerSupervisor } from "../apps/api/src/worker-supervisor.ts";
import { withWorkerStage } from "../apps/api/src/worker-failure.ts";

const url = new URL(parse(fs.readFileSync(".env.local")).DATABASE_URL);
if (!["localhost", "127.0.0.1"].includes(url.hostname))
  throw Error("Local database required");
const pool = new pg.Pool({
  connectionString: url.toString(),
  onConnect: async (db) => {
    await assertProjectDatabase(db);
    await assertRuntimeRole(db);
  },
});
beforeAll(async () => {
  expect((await pool.query("select current_user name")).rows[0].name).toBe(
    "pitchside_api",
  );
});
afterAll(() => pool.end());
const lock = "select pg_advisory_xact_lock(hashtextextended($1,0))";

it("classifies an actual PostgreSQL deadlock and recovers on the next cycle without resubmitting the failed transaction", async () => {
  const left = await pool.connect(),
    right = await pool.connect();
  const keys = [
    `worker-failure:${randomUUID()}`,
    `worker-failure:${randomUUID()}`,
  ];
  const clients = [left, right];
  const calls = [0, 0];
  let first = true;
  const workers = clients.map((db, index) =>
    createWorkerSupervisor([
      {
        name: "scheduling",
        intervalMs: 10,
        run: () =>
          withWorkerStage("booking-notices", async () => {
            calls[index]++;
            if (first) {
              try {
                await db.query(lock, [keys[1 - index]]);
              } finally {
                await db.query("rollback");
              }
            } else await db.query("select 1");
          }),
      },
    ]),
  );
  try {
    for (let i = 0; i < clients.length; i++) {
      await clients[i].query("begin");
      await clients[i].query("set local statement_timeout='5s'");
      await clients[i].query(lock, [keys[i]]);
    }
    await Promise.all(workers.map((w) => w.runOnce()));
    const failed = workers
      .map((w) => w.snapshot().tasks[0])
      .filter((t) => t.failed);
    expect(failed).toHaveLength(1);
    expect(failed[0].lastFailure).toMatchObject({
      category: "database_deadlock",
      stage: "booking-notices",
    });
    expect(calls).toEqual([1, 1]);
    first = false;
    await Promise.all(workers.map((w) => w.runOnce()));
    expect(calls).toEqual([2, 2]);
    for (const w of workers)
      expect(w.snapshot().tasks[0].consecutiveFailures).toBe(0);
    expect(JSON.stringify(workers.map((w) => w.snapshot()))).not.toMatch(
      /worker-failure:|pg_advisory|select |process \d/,
    );
  } finally {
    await Promise.all(clients.map((db) => db.query("rollback")));
    await Promise.all(workers.map((w) => w.stop()));
    clients.forEach((db) => db.release());
  }
}, 10000);

it("reports actual lock timeout, permission, schema and query cancellation without sensitive SQL diagnostics", async () => {
  const holder = await pool.connect(),
    worker = await pool.connect();
  const key = `worker-lock:${randomUUID()}`;
  const statements: [string, string, string][] = [
    ["set local lock_timeout='50ms'", lock, "database_lock_unavailable"],
    [
      "set local statement_timeout='50ms'",
      "select pg_sleep(0.2)",
      "database_cancelled",
    ],
    ["select 1", "select * from auth.users", "database_permission"],
    [
      "select 1",
      "select * from private.nonexistent_private_diagnostic_table",
      "database_schema",
    ],
  ];
  try {
    await holder.query("begin");
    await holder.query(lock, [key]);
    for (const [setup, sql, category] of statements) {
      const w = createWorkerSupervisor([
        {
          name: "scheduling",
          intervalMs: 10,
          run: () =>
            withWorkerStage("booking-and-opportunity-transaction", async () => {
              await worker.query("begin");
              try {
                await worker.query(setup);
                await worker.query(sql, sql === lock ? [key] : []);
              } finally {
                await worker.query("rollback");
              }
            }),
        },
      ]);
      await w.runOnce();
      expect(w.snapshot().tasks[0]).toMatchObject({
        failed: 1,
        lastFailure: { category, stage: "booking-and-opportunity-transaction" },
      });
      expect(JSON.stringify(w.snapshot())).not.toMatch(
        /auth.users|private_diagnostic|worker-lock:|permission denied|statement/,
      );
      await w.stop();
    }
  } finally {
    await holder.query("rollback");
    await worker.query("rollback");
    holder.release();
    worker.release();
  }
});
