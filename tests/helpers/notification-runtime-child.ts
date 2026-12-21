import { createNotificationRuntime } from "../../apps/api/src/notification-runtime.ts";
import {
  pool,
  one,
  requireRuntimeDatabaseContext,
} from "../../apps/api/src/db.ts";
import {
  pipelineConfiguration,
  pipelineProvider,
  type Stage,
} from "./notification-runtime-provider.ts";
requireRuntimeDatabaseContext();
const provider = pipelineProvider(pipelineConfiguration(process.argv[2]));
const kinds: Stage[] = [
  "outbox-publisher",
  "outbox-consumer",
  "email-publisher",
  "email-consumer",
  "ses-feedback",
];
const runtimes = kinds.map((k) =>
  createNotificationRuntime(provider.configuration(k), provider.offline(k)),
);
try {
  const role = (await one(pool, "select current_user role")).role;
  for (const r of runtimes.slice(0, 4)) await r.runOnce();
  if (provider.sends.length !== 1)
    throw Error("Expected one intercepted SES send");
  provider.feedbackFor(provider.sends[0]);
  await runtimes[4].runOnce();
  await Promise.all(runtimes.map((r) => r.stop()));
  console.log(
    JSON.stringify({
      role,
      stages: runtimes.map((r) => r.snapshot()),
      sends: provider.sends.length,
      destroyed: provider.destroyed,
    }),
  );
} finally {
  await Promise.all(runtimes.map((r) => r.stop()));
  await pool.end();
}
