import { mkdir, writeFile } from "node:fs/promises";
import { pool } from "../apps/api/src/db.ts";
import { readRetentionInventory } from "../apps/api/src/retention-inventory.ts";
try {
  const report = await readRetentionInventory(pool);
  const destination = "output/implementation/retention-schema-inventory.json";
  await mkdir("output/implementation", { recursive: true });
  await writeFile(destination, JSON.stringify(report, null, 2) + "\n");
  console.log(
    JSON.stringify({
      destination,
      migration_count: report.migration_count,
      ...report.counts,
    }),
  );
} finally {
  await pool.end();
}
