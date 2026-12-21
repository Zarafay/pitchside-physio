import { z } from "zod";
import {
  localWorkerIntervals,
  localWorkerTasks,
  type LocalWorkerTask,
} from "@pitchside/contracts/worker-health";
import { provisionalPolicy } from "@pitchside/contracts/policies";
import { one, rows, transaction, type DB } from "./db.ts";
import { observeIncident } from "./operational-incidents.ts";
import { describeWorkerFailure, type WorkerFailure } from "./worker-failure.ts";
import type { WorkerTask } from "./worker-supervisor.ts";

export const localWorkerHealthScope = "local-background";
const scopeShape = z.union([
  z.literal(localWorkerHealthScope),
  z.string().regex(/^test-worker-[a-f0-9-]{36}$/),
]);
const taskShape = z.enum(localWorkerTasks);
type Cycle = Readonly<{
  scope: string;
  task: LocalWorkerTask;
  revision: number;
}>;
const issued = new WeakSet<Cycle>();
const revision = async (db: DB) =>
  Number(
    (
      await one(
        db,
        "select nextval('private.operational_observation_revision') revision",
      )
    ).revision,
  );
async function limits(db: DB) {
  await db.query(
    "select set_config('lock_timeout','500ms',true),set_config('statement_timeout','1500ms',true)",
  );
}
async function ensureTarget(db: DB, scope: string, task: LocalWorkerTask) {
  await db.query(
    `insert into private.worker_health(scope,task,interval_ms,grace_seconds,failure_threshold,policy_version,success_due_at)
    values($1,$2,$3,$4,$5,$6,clock_timestamp()+(($3::integer/1000.0)+$4::integer)*interval '1 second') on conflict(scope,task) do nothing`,
    [
      scope,
      task,
      localWorkerIntervals[task],
      provisionalPolicy.workerSuccessGraceSeconds,
      provisionalPolicy.workerFailureThreshold,
      provisionalPolicy.workerHealthPolicyVersion,
    ],
  );
}
// Expected local targets are seeded by migration, including workers that never
// start. Test targets are isolated; subsequent starts never renew their deadline.
export async function beginWorkerCycle(
  task: LocalWorkerTask,
  scope = localWorkerHealthScope,
): Promise<Cycle> {
  taskShape.parse(task);
  scopeShape.parse(scope);
  const token = await transaction(async (db) => {
    await limits(db);
    await ensureTarget(db, scope, task);
    await db.query(
      "select task from private.worker_health where scope=$1 and task=$2 for update",
      [scope, task],
    );
    const n = await revision(db);
    await db.query(
      "update private.worker_health set started_revision=$3,last_started_at=clock_timestamp() where scope=$1 and task=$2",
      [scope, task, n],
    );
    return Object.freeze({ scope, task, revision: n });
  });
  issued.add(token);
  return token;
}
async function evaluate(db: DB, row: any, mayRecover: boolean) {
  const failing = row.consecutive_failures >= row.failure_threshold;
  const overdue =
    new Date(row.success_due_at).getTime() <=
    new Date(row.observed_now).getTime();
  // Healthy sampling/heartbeats cannot recover an incident. Only the committed
  // completion of a newer, successful cycle can authorize recovery.
  if (!failing && !overdue && !mayRecover) return null;
  return observeIncident(db, {
    kind: "ops.worker_unhealthy",
    component: "worker",
    sourceKey: `worker:${row.scope}:${row.task}`,
    revision: await revision(db),
    failing: failing || overdue,
    worker: {
      task: row.task,
      problem: failing
        ? "repeated_failure"
        : overdue
          ? "missing_success"
          : "healthy",
      category: row.failure_category,
      stage: row.failure_stage,
    },
  });
}
export async function finishWorkerCycle(
  cycle: Cycle,
  failure: WorkerFailure | null,
) {
  // Tickets are immutable, process-owned and single-use. Duplicate callbacks or
  // fabricated/cross-source completions cannot assert health.
  if (!issued.delete(cycle)) return false;
  return transaction(async (db) => {
    await limits(db);
    const previous = await one(
      db,
      "select * from private.worker_health where scope=$1 and task=$2 for update",
      [cycle.scope, cycle.task],
    );
    if (
      !previous ||
      Number(previous.completed_revision) >= cycle.revision ||
      Number(previous.started_revision) < cycle.revision
    )
      return false;
    const row = await one(
      db,
      `update private.worker_health set completed_revision=$3,last_completed_at=clock_timestamp(),
      consecutive_failures=case when $4::boolean then least(failure_threshold,consecutive_failures+1) else 0 end,
      failure_category=$5,failure_stage=$6,
      last_success_at=case when $4::boolean then last_success_at else clock_timestamp() end,
      success_due_at=case when $4::boolean then success_due_at else clock_timestamp()+(interval_ms/1000.0+grace_seconds)*interval '1 second' end
      where scope=$1 and task=$2 returning *,clock_timestamp() observed_now`,
      [
        cycle.scope,
        cycle.task,
        cycle.revision,
        !!failure,
        failure?.category ?? null,
        failure?.stage ?? null,
      ],
    );
    await evaluate(db, row, !failure);
    return true;
  });
}
export async function monitorWorkerHealth(scope = localWorkerHealthScope) {
  scopeShape.parse(scope);
  return transaction(async (db) => {
    await limits(db);
    const targets = await rows(
      db,
      "select *,clock_timestamp() observed_now from private.worker_health where scope=$1 order by task for update skip locked limit 100",
      [scope],
    );
    let incidents = 0;
    for (const row of targets) if (await evaluate(db, row, false)) incidents++;
    return { checked: targets.length, incidents };
  });
}
export function observeWorkerTask(
  task: WorkerTask,
  scope = localWorkerHealthScope,
): WorkerTask {
  const name = taskShape.parse(task.name);
  scopeShape.parse(scope);
  if (task.intervalMs !== localWorkerIntervals[name])
    throw Error("Worker cadence differs from monitored target");
  const report = () => console.error("Worker health observation unavailable");
  return {
    ...task,
    run: async () => {
      let cycle: Cycle | undefined;
      try {
        cycle = await beginWorkerCycle(name, scope);
      } catch {
        report();
      }
      const finish = async (failure: WorkerFailure | null) => {
        if (!cycle) return;
        try {
          await finishWorkerCycle(cycle, failure);
        } catch {
          report();
        }
      };
      let result: unknown;
      try {
        result = await task.run();
      } catch (error) {
        await finish(describeWorkerFailure(error));
        throw error;
      }
      await finish(null);
      return result;
    },
  };
}
