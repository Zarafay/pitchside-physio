import { pool, requireRuntimeDatabaseContext } from "./db.ts";
import { createWorkerSupervisor } from "./worker-supervisor.ts";
import { createRuntimeShutdown } from "./runtime-shutdown.ts";
import { localWorkerTasks } from "./local-workers.ts";
requireRuntimeDatabaseContext();
const args = process.argv.slice(2);
if (args.some((a) => a !== "--watch") || args.length > 1)
  throw Error("Usage: worker.ts [--watch]");
const workers = createWorkerSupervisor(
  localWorkerTasks(args.includes("--watch")),
  (name, failure) =>
    console.error("Worker cycle failed", { task: name, ...failure }),
);
const shutdown = createRuntimeShutdown({
  stopWorkers: () => workers.stop(),
  closeIngress: async () => {},
  closeResources: () => pool.end(),
  report: (reason) => console.error("Worker shutdown incomplete", { reason }),
});
let stopping = false;
const close = () => {
  stopping = true;
  void shutdown().then((ok) => process.exit(ok ? 0 : 1));
};
process.on("SIGINT", close);
process.on("SIGTERM", close);
if (args.includes("--watch")) {
  workers.start({ immediate: true });
  console.log(
    "Pitchside local workers running; external provider delivery disabled",
  );
} else {
  const result = await workers.runOnce();
  if (!stopping) {
    const ok = await shutdown();
    process.exitCode = ok && result.tasks.every((t) => t.failed === 0) ? 0 : 1;
    process.off("SIGINT", close);
    process.off("SIGTERM", close);
  }
}
