import { createWorkerSupervisor } from "../../apps/api/src/worker-supervisor.ts";
import { createRuntimeShutdown } from "../../apps/api/src/runtime-shutdown.ts";
const hung = process.argv.includes("--hung");
let release!: () => void;
const gate = new Promise<void>((r) => (release = r));
const supervisor = createWorkerSupervisor([
  {
    name: "delivery",
    intervalMs: 10,
    run: async () => {
      process.send?.("started");
      await gate;
      process.send?.("finished");
    },
  },
]);
const stop = createRuntimeShutdown({
  stopWorkers: () => supervisor.stop(),
  closeIngress: async () => {
    process.send?.("ingress-closed");
  },
  closeResources: async () => {
    process.send?.("resources-closed");
  },
  deadlineMs: hung ? 100 : 2000,
  report: (r) => process.send?.(r),
});
process.on("message", (m) => {
  if (m === "release") release();
});
process.on("SIGTERM", () => {
  void stop().then((ok) => process.exit(ok ? 0 : 1));
});
supervisor.start({ immediate: true });
