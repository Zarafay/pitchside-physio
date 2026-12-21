import { pool, requireRuntimeDatabaseContext } from "./db.ts";
import { localWorkerMonitorTasks } from "./worker-monitor-runtime.ts";
import { createWorkerSupervisor } from "./worker-supervisor.ts";
import { createRuntimeShutdown } from "./runtime-shutdown.ts";
requireRuntimeDatabaseContext();
const args = process.argv.slice(2);
if (args.some((a) => a !== "--watch") || args.length > 1)
  throw Error("Usage: worker-health-monitor.ts [--watch]");
const workers = createWorkerSupervisor(
  localWorkerMonitorTasks(),
  (task, failure) =>
    console.error("Monitor cycle failed", { task, ...failure }),
);
const shutdown = createRuntimeShutdown({
  stopWorkers: () => workers.stop(),
  closeIngress: async () => {},
  closeResources: () => pool.end(),
  report: (reason) => console.error("Monitor shutdown incomplete", { reason }),
});
let stopping = false;
const close = () => {
  stopping = true;
  void shutdown().then((ok) => process.exit(ok ? 0 : 1));
};
process.on("SIGTERM", close);
process.on("SIGINT", close);
if (args.includes("--watch")) {
  workers.start({ immediate: true });
  console.log(
    "Pitchside local worker monitor running; fallback email stays in Mailpit",
  );
} else {
  const result = await workers.runOnce();
  if (!stopping) {
    const ok = await shutdown();
    process.exitCode = ok && result.tasks.every((t) => t.failed === 0) ? 0 : 1;
    process.off("SIGTERM", close);
    process.off("SIGINT", close);
  }
}
