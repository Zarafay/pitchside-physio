import { pool } from "../../apps/api/src/db.ts";
import { observeWorkerTask } from "../../apps/api/src/worker-health.ts";
import { localWorkerMonitorTasks } from "../../apps/api/src/worker-monitor-runtime.ts";
import { createWorkerSupervisor } from "../../apps/api/src/worker-supervisor.ts";
const [scope, mode] = process.argv.slice(2);
if (
  !/^test-worker-[a-f0-9-]{36}$/.test(scope) ||
  !["hang", "success", "monitor"].includes(mode)
)
  throw Error("Invalid fixture mode");
const tasks =
  mode === "monitor"
    ? localWorkerMonitorTasks(scope)
    : [
        observeWorkerTask(
          {
            name: "scheduling",
            intervalMs: 2500,
            run: async () => {
              process.send?.("entered");
              if (mode === "hang") await new Promise(() => {});
            },
          },
          scope,
        ),
      ];
const workers = createWorkerSupervisor(tasks);
if (mode === "hang") workers.start({ immediate: true });
else {
  const result = await workers.runOnce();
  await workers.stop();
  await pool.end();
  console.log(
    JSON.stringify({
      tasks: result.tasks.map((t) => ({
        name: t.name,
        failed: t.failed,
        completed: t.completed,
      })),
    }),
  );
  process.exitCode = result.tasks.every((t) => t.failed === 0) ? 0 : 1;
}
