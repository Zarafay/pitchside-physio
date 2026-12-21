import { afterAll, it, expect } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import { parse } from "dotenv";
import { pool } from "../apps/api/src/db.ts";
afterAll(() => pool.end());
it.each([
  ["private.moderation_flags", "moderation-flag-deadlines"],
  ["private.support_cases", "support-response-deadlines"],
  ["private.provider_disputes", "provider-dispute-deadlines"],
  ["private.case_evidence_requests", "case-evidence-deadlines"],
  ["public.credentials", "credential-notices"],
] as const)(
  "records the actual scheduler stage when %s is unavailable, then runs successfully after release",
  async (table, stage) => {
    const holder = await pool.connect();
    const config = parse(fs.readFileSync(".env.local"));
    const url = new URL(config.DATABASE_URL);
    // Apply the timeout only to this restricted test process, never the live API.
    url.searchParams.set(
      "options",
      "-c lock_timeout=150ms -c statement_timeout=5000ms",
    );
    const script = `import {pool} from './apps/api/src/db.ts';import {schedule} from './apps/api/src/scheduler.ts';import {createWorkerSupervisor} from './apps/api/src/worker-supervisor.ts';const w=createWorkerSupervisor([{name:'scheduling',intervalMs:2500,run:schedule}]);try{const state=await w.runOnce();console.log(JSON.stringify(state));}finally{await w.stop();await pool.end();}`;
    const run = () =>
      promisify(execFile)(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "-e", script],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            ...config,
            DATABASE_URL: url.toString(),
            PITCHSIDE_DB_CONTEXT: "runtime",
          },
          timeout: 15000,
        },
      );
    try {
      await holder.query("begin");
      await holder.query("set local lock_timeout='3s'");
      await holder.query(`lock table ${table} in access exclusive mode`);
      const failed = await run();
      const task = JSON.parse(failed.stdout).tasks[0];
      expect(task).toMatchObject({
        failed: 1,
        completed: 0,
        lastFailure: { category: "database_lock_unavailable", stage },
      });
      expect(failed.stdout + failed.stderr).not.toContain(table);
      expect(failed.stdout + failed.stderr).not.toMatch(
        /postgres:|statement|password|select |PRIVATE/,
      );
    } finally {
      await holder.query("rollback");
      holder.release();
    }
    const healthy = JSON.parse((await run()).stdout).tasks[0];
    expect(healthy).toMatchObject({
      failed: 0,
      completed: 1,
      lastFailure: null,
    });
  },
  30000,
);
