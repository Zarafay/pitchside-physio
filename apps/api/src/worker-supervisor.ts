import { describeWorkerFailure, type WorkerFailure } from "./worker-failure.ts";
export type WorkerTask = {
  name: string;
  intervalMs: number;
  run(): Promise<unknown>;
};
type TaskState = {
  name: string;
  running: boolean;
  completed: number;
  failed: number;
  consecutiveFailures: number;
  lastStartedAt: number | null;
  lastFinishedAt: number | null;
  lastSucceededAt: number | null;
  lastFailure: WorkerFailure | null;
};
/** Scheduling is process-local. Durable claims and idempotency remain in each
 * task's database boundary; this class never resets leases or replays sends. */
export function createWorkerSupervisor(
  tasks: WorkerTask[],
  onFailure: (name: string, failure: WorkerFailure) => void = () => {},
) {
  const names = new Set<string>();
  for (const t of tasks) {
    if (
      !/^[a-z][a-z0-9-]{0,63}$/.test(t.name) ||
      names.has(t.name) ||
      !Number.isInteger(t.intervalMs) ||
      t.intervalMs < 10 ||
      t.intervalMs > 2147483647
    )
      throw Error("Invalid worker task configuration");
    names.add(t.name);
  }
  const entries = tasks.map((task) => ({
    task: { ...task },
    state: {
      name: task.name,
      running: false,
      completed: 0,
      failed: 0,
      consecutiveFailures: 0,
      lastStartedAt: null,
      lastFinishedAt: null,
      lastSucceededAt: null,
      lastFailure: null,
    } as TaskState,
    timer: undefined as ReturnType<typeof setTimeout> | undefined,
    pending: undefined as Promise<void> | undefined,
  }));
  let phase: "created" | "running" | "stopping" | "stopped" = "created";
  let stopping: Promise<void> | undefined;
  const snapshot = () => ({
    phase,
    tasks: entries.map((e) => ({
      ...e.state,
      lastFailure: e.state.lastFailure ? { ...e.state.lastFailure } : null,
    })),
  });
  function execute(e: (typeof entries)[number]) {
    if (phase === "stopping" || phase === "stopped") return Promise.resolve();
    if (e.pending) return e.pending;
    e.state.running = true;
    e.state.lastStartedAt = Date.now();
    e.pending = Promise.resolve()
      .then(() => e.task.run())
      .then(
        () => {
          e.state.completed++;
          e.state.consecutiveFailures = 0;
          e.state.lastSucceededAt = Date.now();
        },
        (error) => {
          e.state.failed++;
          e.state.consecutiveFailures++;
          e.state.lastFailure = describeWorkerFailure(error);
          // Report only fixed categories and code-owned stages. Never the error.
          try {
            onFailure(e.task.name, { ...e.state.lastFailure });
          } catch {
            /* A reporter cannot stop work. */
          }
        },
      )
      .finally(() => {
        e.state.running = false;
        e.state.lastFinishedAt = Date.now();
        e.pending = undefined;
      });
    return e.pending;
  }
  return {
    snapshot,
    start(options: { immediate?: boolean; keepAlive?: boolean } = {}) {
      if (phase !== "created")
        throw Error("Worker supervisor already started or stopped");
      phase = "running";
      for (const e of entries) {
        const schedule = (delay: number) => {
          if (phase !== "running") return;
          e.timer = setTimeout(async () => {
            e.timer = undefined;
            await execute(e);
            schedule(e.task.intervalMs);
          }, delay);
          if (options.keepAlive === false) e.timer.unref();
        };
        schedule(options.immediate ? 0 : e.task.intervalMs);
      }
    },
    async runOnce() {
      // Preserve dependency order for command-line maintenance. A rejected task
      // does not prevent subsequent tasks. Continuous mode uses independent loops.
      for (const e of entries) await execute(e);
      return snapshot();
    },
    stop() {
      if (stopping) return stopping;
      phase = "stopping";
      for (const e of entries) if (e.timer) clearTimeout(e.timer);
      stopping = Promise.all(entries.map((e) => e.pending)).then(() => {
        phase = "stopped";
      });
      return stopping;
    },
  };
}
