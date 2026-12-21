import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { pool } from "../apps/api/src/db.ts";
import { readRetentionInventory } from "../apps/api/src/retention-inventory.ts";
import {
  createRetentionPolicyDraft,
  validateRetentionCoverage,
} from "../apps/api/src/retention-policy.ts";

const policyPath = "planning/retention-policy.local.json";
try {
  if (process.argv.slice(2).some((arg) => arg !== "--init"))
    throw new Error("Usage: validate-retention-policy.ts [--init]");
  // Always check current catalogue metadata; a saved inventory cannot hide a
  // newly added field or association from this preflight.
  const inventory = await readRetentionInventory(pool);
  if (process.argv.includes("--init")) {
    await writeFile(
      policyPath,
      JSON.stringify(
        createRetentionPolicyDraft(inventory, "local-provisional-v1"),
        null,
        2,
      ) + "\n",
      {
        flag: "wx",
        mode: 0o600,
      },
    );
  }
  if ((await stat(policyPath)).size > 1024 * 1024)
    throw new Error("Retention policy exceeds the 1 MiB input limit");
  const policyBytes = await readFile(policyPath);
  let input: unknown;
  try {
    input = JSON.parse(policyBytes.toString("utf8"));
  } catch {
    throw new Error(
      "Retention policy must be valid JSON; input values were not logged",
    );
  }
  const result = validateRetentionCoverage(inventory, input);
  const counts: Record<string, number> = {};
  for (const issue of result.issues)
    counts[issue.code] = (counts[issue.code] || 0) + 1;
  const report = {
    checked_at: new Date().toISOString(),
    local_only: true,
    read_only: true,
    policy_path: policyPath,
    policy_sha256: createHash("sha256").update(policyBytes).digest("hex"),
    schema_sha256: inventory.schema_sha256,
    migration_count: inventory.migration_count,
    coverage_complete: result.coverage_complete,
    execution_authorized: false,
    note: "Structural coverage only; no approval, ownership proof, supported executor or erasure is implied.",
    issue_counts: counts,
    issues: result.issues,
  };
  await mkdir("output/implementation", { recursive: true });
  await writeFile(
    "output/implementation/retention-policy-validation.json",
    JSON.stringify(report, null, 2) + "\n",
  );
  console.log(
    JSON.stringify({
      coverage_complete: result.coverage_complete,
      execution_authorized: false,
      issue_counts: counts,
    }),
  );
  if (!result.coverage_complete) process.exitCode = 1;
} finally {
  await pool.end();
}
