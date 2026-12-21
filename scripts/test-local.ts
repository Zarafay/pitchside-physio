import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { pool } from "../apps/api/src/db.ts";
import { waitForSharedIPBudget } from "./test-budget.ts";

try {
  await waitForSharedIPBudget();
} finally {
  await pool.end();
}
const runner = fileURLToPath(
  new URL("../node_modules/vitest/vitest.mjs", import.meta.url),
);
const child = spawn(
  process.execPath,
  [runner, "run", "--no-file-parallelism", ...process.argv.slice(2)],
  { stdio: "inherit", env: process.env },
);
child.on("error", (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => child.kill(signal));
child.on("exit", (code, signal) => {
  process.exitCode = code ?? (signal ? 1 : 0);
});
