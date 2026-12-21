import {
  createSnsPushTransport,
  type SnsPushConfiguration,
} from "./sns-push.ts";
import {
  claimPush,
  deliverPush,
  expireUnplannedPush,
  planNextPush,
  recoverPushClaims,
} from "./push-delivery.ts";
import { createWorkerSupervisor } from "./worker-supervisor.ts";
import {
  notificationWorkClassShape,
  type NotificationWorkClass,
} from "./notification-work-class.ts";

/** Internal composition only. The local API/daemon never activate this runtime.
 * Local callers require an intercepted SDK transport; no environment switch
 * enables real SNS. Each cycle is bounded and cross-process claims remain in DB. */
export function createPushRuntime(
  configuration: SnsPushConfiguration,
  offline?: Parameters<typeof createSnsPushTransport>[1],
  options: {
    intervalMs?: number;
    onFailure?: (name: string) => void;
    workClass?: NotificationWorkClass;
  } = {},
) {
  notificationWorkClassShape.optional().parse(options.workClass);
  const intervalMs = options.intervalMs ?? 1000;
  if (!Number.isInteger(intervalMs) || intervalMs < 10 || intervalMs > 60000)
    throw Error("Invalid push worker interval");
  const transport = createSnsPushTransport(configuration, offline);
  const supervisor = createWorkerSupervisor(
    [
      { name: "push-expiry", intervalMs, run: () => expireUnplannedPush(100) },
      {
        name: "push-planning",
        intervalMs,
        run: () => planNextPush(transport.scope, options.workClass),
      },
      {
        name: "push-recovery",
        intervalMs,
        run: () => recoverPushClaims(transport.scope),
      },
      {
        name: "push-dispatch",
        intervalMs,
        run: async () => {
          const attempt = await claimPush(
            transport.scope,
            undefined,
            options.workClass,
          );
          if (attempt) await deliverPush(attempt, transport);
        },
      },
    ],
    options.onFailure,
  );
  let stopping: Promise<void> | undefined;
  return {
    start: supervisor.start,
    runOnce: supervisor.runOnce,
    snapshot: supervisor.snapshot,
    stop() {
      // Never destroy provider clients beneath an in-flight publish. Pool
      // ownership and the outer shutdown deadline belong to the process owner.
      return (stopping ??= supervisor.stop().then(() => transport.close()));
    },
  };
}
