import fs from "node:fs";
import { createHash } from "node:crypto";
import { inventoryAdminRoutes } from "../scripts/admin-route-inventory.ts";
const inventory = inventoryAdminRoutes();
const sourceFiles = [...new Set(inventory.map((x) => x.file))];
const report = {
  reproduce: "node --import tsx planning/audit_admin_endpoints.ts",
  reviewed_at: new Date().toISOString(),
  status: "source_inventory_not_runtime_acceptance",
  local_only: true,
  release_ready: false,
  routes: inventory.sort(
    (a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method),
  ),
  count: inventory.length,
  without_direct_admin_guard: inventory.filter((x) => !x.direct_admin_guard),
  source_sha256: Object.fromEntries(
    sourceFiles.map((f) => [
      f,
      createHash("sha256").update(fs.readFileSync(f)).digest("hex"),
    ]),
  ),
  limits: [
    "A direct guard call in a handler is source evidence; this scan alone does not prove that every role, parameter, concurrency boundary or downstream query is safe.",
    "Only literal /api/v1/admin routes are inventoried; dynamic registration and privileged actions on other paths require separate review.",
    "The historical 24 endpoint/192 denial matrix is a subset; later workflow verification artifacts supply separate checks.",
  ],
};
fs.mkdirSync("output/implementation", { recursive: true });
fs.writeFileSync(
  "output/implementation/admin-endpoint-source-inventory.json",
  JSON.stringify(report, null, 2) + "\n",
);
console.log({
  routes: report.count,
  without_direct_admin_guard: report.without_direct_admin_guard,
});
