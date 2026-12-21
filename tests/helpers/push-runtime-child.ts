import { createPushRuntime } from "../../apps/api/src/push-runtime.ts";
import {
  pool,
  one,
  requireRuntimeDatabaseContext,
} from "../../apps/api/src/db.ts";
import {
  pushRuntimeConfig,
  pushRuntimeProvider,
} from "./push-runtime-provider.ts";
requireRuntimeDatabaseContext();
const p = pushRuntimeProvider(),
  runtime = createPushRuntime(pushRuntimeConfig, p.offline);
try {
  const role = await one(pool, "select current_user role");
  await runtime.runOnce();
  await runtime.runOnce();
  await runtime.stop();
  console.log(
    JSON.stringify({
      role: role.role,
      snapshot: runtime.snapshot(),
      publishes: p.calls.filter((c) => c === "Publish").length,
      destroyed: p.destroyed,
    }),
  );
} finally {
  await runtime.stop();
  await pool.end();
}
