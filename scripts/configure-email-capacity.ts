import fs from "node:fs";
import { pool, transaction } from "../apps/api/src/db.ts";
import { configureEmailCapacityPolicy } from "../apps/api/src/email-capacity-policy.ts";
try {
  if (process.env.PITCHSIDE_DB_CONTEXT !== "admin" || process.argv.length !== 3)
    throw Error(
      "Usage: PITCHSIDE_DB_CONTEXT=admin tsx scripts/configure-email-capacity.ts policy.json",
    );
  if (fs.statSync(process.argv[2]).size > 8192)
    throw Error("Policy file too large");
  const input = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
  console.log(
    await transaction((db) => configureEmailCapacityPolicy(db, input)),
  );
} finally {
  await pool.end();
}
