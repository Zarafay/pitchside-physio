import { expect, it } from "vitest";
import {
  createRetentionPolicyDraft,
  validateRetentionCoverage,
  type RetentionInventory,
  type RetentionPolicy,
} from "../apps/api/src/retention-policy.ts";

// Pure policy tests: no API, Auth, database, filesystem or external provider.
const inventory: RetentionInventory = {
  schema_sha256: "a".repeat(64),
  tables: [
    {
      relation: "public.profiles",
      columns: [{ column: "id" }, { column: "bio" }],
    },
    {
      relation: "private.payments",
      columns: [{ column: "id" }, { column: "amount" }],
    },
  ],
};
const reason =
  "Synthetic policy fixture only, not a production retention decision.";
function covered(): RetentionPolicy {
  const policy = createRetentionPolicyDraft(inventory, "fixture-v1");
  policy.tables[0].scope = {
    kind: "subject_owned",
    selector: "fixture.profile",
    reason,
  };
  policy.tables[0].fields[0].decision = {
    action: "retain",
    reason,
    policy_ref: "fixture.reference",
    review_after_days: 30,
  };
  policy.tables[0].fields[1].decision = {
    action: "redact",
    reason,
    handler: "fixture.profile_bio",
  };
  policy.tables[1].scope = {
    kind: "shared",
    selector: "fixture.payment_participants",
    reason,
  };
  for (const field of policy.tables[1].fields)
    field.decision = {
      action: "retain",
      reason,
      policy_ref: "fixture.financial_review",
      review_after_days: 30,
    };
  for (const surface of policy.external_surfaces)
    surface.decision = {
      action: "retain",
      reason,
      policy_ref: "fixture.external_review",
      review_after_days: 7,
    };
  return policy;
}
const codes = (policy: unknown, current = inventory) =>
  validateRetentionCoverage(current, policy).issues.map((issue) => issue.code);

it("keeps every generated field, table scope and external surface unreviewed", () => {
  const policy = createRetentionPolicyDraft(inventory, "fixture-v1");
  const result = validateRetentionCoverage(inventory, policy);
  expect(result.coverage_complete).toBe(false);
  expect(
    result.issues.filter((x) => x.code === "unreviewed_field"),
  ).toHaveLength(4);
  expect(
    result.issues.filter((x) => x.code === "unreviewed_scope"),
  ).toHaveLength(2);
  expect(
    result.issues.filter((x) => x.code === "unreviewed_surface"),
  ).toHaveLength(7);
});
it("accepts explicit coverage without returning execution or approval authority", () => {
  const result = validateRetentionCoverage(inventory, covered());
  expect(result.coverage_complete).toBe(true);
  expect(result.issues).toEqual([]);
  expect(result).not.toHaveProperty("execution_authorized");
  expect(result).not.toHaveProperty("approved");
});
it("rejects schema drift even when all field names remain the same", () => {
  expect(
    codes(covered(), { ...inventory, schema_sha256: "b".repeat(64) }),
  ).toContain("schema_changed");
});
it("detects new columns independently of the supplied fingerprint", () => {
  const current = structuredClone(inventory);
  current.tables[0].columns.push({ column: "phone" });
  expect(codes(covered(), current)).toContain("missing_field");
});
it("detects new tables instead of assuming they contain no subject data", () => {
  const current = structuredClone(inventory);
  current.tables.push({
    relation: "private.new_history",
    columns: [{ column: "payload" }],
  });
  expect(codes(covered(), current)).toContain("missing_table");
});
it("rejects duplicate table and column decisions rather than taking the last value", () => {
  const policy = covered();
  policy.tables.push(structuredClone(policy.tables[0]));
  policy.tables[0].fields.push(structuredClone(policy.tables[0].fields[0]));
  expect(codes(policy)).toEqual(
    expect.arrayContaining(["duplicate_table", "duplicate_field"]),
  );
});
it("rejects unknown or renamed tables and fields", () => {
  const policy = covered();
  policy.tables[0].fields[1].column = "old_bio";
  policy.tables[1].relation = "private.old_payments";
  expect(codes(policy)).toEqual(
    expect.arrayContaining([
      "unknown_field",
      "missing_field",
      "unknown_table",
      "missing_table",
    ]),
  );
});
it("requires each external surface once, including restoration protection", () => {
  const policy = covered();
  policy.external_surfaces.pop();
  policy.external_surfaces.push(structuredClone(policy.external_surfaces[0]));
  expect(codes(policy)).toEqual(
    expect.arrayContaining(["duplicate_surface", "missing_surface"]),
  );
});
it("rejects a claimed non-subject table with a contradictory field cleanup", () => {
  const policy = covered();
  policy.tables[0].scope = { kind: "not_subject_data", reason };
  expect(codes(policy)).toContain("conflicting_scope");
});
it.each([
  { action: "retain", reason },
  {
    action: "retain",
    reason,
    policy_ref: "fixture.review",
    review_after_days: 0,
  },
  {
    action: "retain",
    reason,
    policy_ref: "fixture.review",
    review_after_days: 1.5,
  },
  { action: "redact", reason },
  { action: "erase", reason, handler: "DELETE FROM public.profiles" },
  { action: "not_subject_data", reason: "" },
  { action: "unreviewed", reason },
])("rejects incomplete/ambiguous field decisions %#", (decision) => {
  const policy: any = covered();
  policy.tables[0].fields[0].decision = decision;
  expect(codes(policy)).toContain("invalid_policy");
});
it("never echoes untrusted policy values into diagnostics", () => {
  const policy: any = covered();
  policy.tables[0].fields[0].decision.handler = "private-secret@example.test";
  const result = validateRetentionCoverage(inventory, policy);
  expect(result.policy).toBeNull();
  expect(JSON.stringify(result)).not.toContain("private-secret");
  expect(result.issues.length).toBeGreaterThan(0);
});
it("rejects a client-supplied approval or arbitrary executable selector", () => {
  const policy: any = covered();
  policy.approved = true;
  policy.tables[0].scope.sql = "delete from profiles";
  expect(codes(policy)).toContain("invalid_policy");
});
it("rejects an empty or internally duplicated trusted inventory", () => {
  expect(codes(covered(), { ...inventory, tables: [] })).toEqual([
    "invalid_inventory",
  ]);
  const current = structuredClone(inventory);
  current.tables[0].columns.push({ column: "id" });
  expect(codes(covered(), current)).toEqual(["invalid_inventory"]);
  expect(() => createRetentionPolicyDraft(current, "fixture-v1")).toThrow(
    "Invalid retention inventory",
  );
});
