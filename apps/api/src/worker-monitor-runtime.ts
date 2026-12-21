import { monitorEmailCapacity } from "./email-capacity-monitor.ts";
import {
  monitorWorkerHealth,
  localWorkerHealthScope,
} from "./worker-health.ts";
import { remindDueIncidents } from "./operational-incidents.ts";
import { runWorker } from "./events.ts";
import type { WorkerTask } from "./worker-supervisor.ts";
// Independent loops intentionally never renew background-worker health. The
// fallback uses the existing durable notification claims and local Mailpit.
export function localWorkerMonitorTasks(
  scope = localWorkerHealthScope,
): WorkerTask[] {
  return [
    ...(scope === localWorkerHealthScope
      ? [
          {
            name: "email-capacity-monitor",
            intervalMs: 5000,
            run: () => monitorEmailCapacity(),
          },
        ]
      : []),
    {
      name: "worker-health-monitor",
      intervalMs: 5000,
      run: () => monitorWorkerHealth(scope),
    },
    { name: "incident-reminders", intervalMs: 5000, run: remindDueIncidents },
    { name: "notification-fallback", intervalMs: 2500, run: runWorker },
  ];
}
