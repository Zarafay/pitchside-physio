import fs from "node:fs";
import { pool, one } from "../../apps/api/src/db.ts";
import { notificationLaneConfigurations } from "../../apps/api/src/notification-lanes.ts";
import { createNotificationRuntime } from "../../apps/api/src/notification-runtime.ts";
import {
  pipelineProvider,
  type Stage,
} from "./notification-runtime-provider.ts";
const configuration = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
notificationLaneConfigurations(configuration);
if ((await one(pool, "select current_user name")).name !== "pitchside_api")
  throw Error("Restricted load worker required");
const providers = {
  essential: pipelineProvider(configuration.essential, {
    beforeSend: () => new Promise((r) => setTimeout(r, 100)),
  }),
  discovery: pipelineProvider(configuration.discovery, {
    beforeSend: () => new Promise((r) => setTimeout(r, 100)),
  }),
};
const stages: Stage[] = [
  "outbox-publisher",
  "outbox-consumer",
  "email-publisher",
  "email-consumer",
];
const runtimes = Object.values(providers).flatMap((p) =>
  stages.map((stage) =>
    createNotificationRuntime(p.configuration(stage), p.offline(stage)),
  ),
);
const accepted: Record<string, number> = {};
const snapshot = () => {
  for (const p of Object.values(providers))
    for (const send of p.sends) {
      const id = send.input.EmailTags.find(
        (t: any) => t.Name === "pitchside_delivery",
      )?.Value;
      if (id && !accepted[id]) accepted[id] = Date.now();
    }
  return {
    accepted,
    essential_sends: providers.essential.sends.length,
    discovery_sends: providers.discovery.sends.length,
    workers: runtimes.map((r) => r.snapshot()),
  };
};
let interval: ReturnType<typeof setInterval> | undefined,
  stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  if (interval) clearInterval(interval);
  await Promise.all(runtimes.map((r) => r.stop()));
  process.send?.({ kind: "final", ...snapshot() });
  await pool.end();
  process.exit(0);
}
process.on("message", (m: any) => {
  if (m.kind === "start") {
    for (const r of runtimes) r.start({ immediate: true });
    interval = setInterval(
      () => process.send?.({ kind: "progress", ...snapshot() }),
      200,
    );
  }
  if (m.kind === "stop") void stop();
});
process.on("SIGTERM", () => void stop());
process.send?.({ kind: "ready", runtime_user: "pitchside_api" });
