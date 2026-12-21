import { z } from "zod";

// This validates policy coverage, not execution authority or legal adequacy.
// The executor must independently bind a fresh inventory, subject proof,
// administrator authority, approved policy, live holds and supported handlers.
export const retentionSurfaces = [
  "auth",
  "object_storage",
  "email",
  "push",
  "payments",
  "logs",
  "backups",
] as const;
const identifier = z.string().regex(/^[a-z][a-z0-9_]{0,62}$/);
const reference = z.string().regex(/^[a-z][a-z0-9_.:-]{0,127}$/);
const reason = z.string().trim().min(10).max(2000);
const decision = z.discriminatedUnion("action", [
  z.object({ action: z.literal("unreviewed") }).strict(),
  z.object({ action: z.literal("erase"), reason, handler: reference }).strict(),
  z
    .object({ action: z.literal("redact"), reason, handler: reference })
    .strict(),
  z
    .object({
      action: z.literal("retain"),
      reason,
      policy_ref: reference,
      // This is a review cadence, not a claim about a lawful retention duration.
      review_after_days: z.number().int().min(1).max(365),
    })
    .strict(),
  z.object({ action: z.literal("not_subject_data"), reason }).strict(),
]);
const tableScope = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("unreviewed") }).strict(),
  z
    .object({ kind: z.literal("subject_owned"), reason, selector: reference })
    .strict(),
  z.object({ kind: z.literal("shared"), reason, selector: reference }).strict(),
  z.object({ kind: z.literal("not_subject_data"), reason }).strict(),
]);
const policySchema = z
  .object({
    version: reference,
    schema_sha256: z.string().regex(/^[a-f0-9]{64}$/),
    tables: z
      .array(
        z
          .object({
            relation: z
              .string()
              .regex(/^(public|private)\.[a-z][a-z0-9_]{0,62}$/),
            scope: tableScope,
            fields: z
              .array(z.object({ column: identifier, decision }).strict())
              .max(4096),
          })
          .strict(),
      )
      .max(4096),
    external_surfaces: z
      .array(
        z
          .object({
            surface: z.enum(retentionSurfaces),
            decision,
          })
          .strict(),
      )
      .max(retentionSurfaces.length),
  })
  .strict();
export type RetentionPolicy = z.infer<typeof policySchema>;
export type RetentionInventory = {
  schema_sha256: string;
  tables: { relation: string; columns: { column: string }[] }[];
};
export type CoverageIssue = {
  code:
    | "invalid_policy"
    | "invalid_inventory"
    | "schema_changed"
    | "duplicate_table"
    | "unknown_table"
    | "missing_table"
    | "unreviewed_scope"
    | "duplicate_field"
    | "unknown_field"
    | "missing_field"
    | "unreviewed_field"
    | "conflicting_scope"
    | "duplicate_surface"
    | "missing_surface"
    | "unreviewed_surface";
  path: string;
};

function validInventory(inventory: RetentionInventory) {
  if (!/^[a-f0-9]{64}$/.test(inventory.schema_sha256)) return false;
  const relations = new Set<string>();
  if (!inventory.tables.length) return false;
  for (const table of inventory.tables) {
    if (relations.has(table.relation) || !table.columns.length) return false;
    relations.add(table.relation);
    const columns = new Set<string>();
    for (const field of table.columns) {
      if (columns.has(field.column)) return false;
      columns.add(field.column);
    }
  }
  return true;
}

export function createRetentionPolicyDraft(
  inventory: RetentionInventory,
  version: string,
): RetentionPolicy {
  if (!validInventory(inventory))
    throw new Error("Invalid retention inventory");
  return policySchema.parse({
    version,
    schema_sha256: inventory.schema_sha256,
    tables: inventory.tables.map((table) => ({
      relation: table.relation,
      scope: { kind: "unreviewed" },
      fields: table.columns.map(({ column }) => ({
        column,
        decision: { action: "unreviewed" },
      })),
    })),
    external_surfaces: retentionSurfaces.map((surface) => ({
      surface,
      decision: { action: "unreviewed" },
    })),
  });
}

export function validateRetentionCoverage(
  inventory: RetentionInventory,
  input: unknown,
): {
  coverage_complete: boolean;
  issues: CoverageIssue[];
  policy: RetentionPolicy | null;
} {
  const issues: CoverageIssue[] = [];
  const add = (code: CoverageIssue["code"], path: string) =>
    issues.push({ code, path });
  if (!validInventory(inventory))
    return {
      coverage_complete: false,
      issues: [{ code: "invalid_inventory", path: "inventory" }],
      policy: null,
    };
  const parsed = policySchema.safeParse(input);
  if (!parsed.success)
    return {
      coverage_complete: false,
      // Never echo policy values (which may contain an accidentally pasted
      // address or credential) into logs or validation reports.
      issues: parsed.error.issues.map((issue) => ({
        code: "invalid_policy",
        path: issue.path.join("."),
      })),
      policy: null,
    };
  const policy = parsed.data;
  if (policy.schema_sha256 !== inventory.schema_sha256)
    add("schema_changed", "schema_sha256");
  const expected = new Map(
    inventory.tables.map((table) => [table.relation, table]),
  );
  const seen = new Set<string>();
  for (const [i, table] of policy.tables.entries()) {
    const path = `tables.${i}`;
    if (seen.has(table.relation)) add("duplicate_table", path);
    seen.add(table.relation);
    const actual = expected.get(table.relation);
    if (!actual) {
      add("unknown_table", path);
      continue;
    }
    if (table.scope.kind === "unreviewed")
      add("unreviewed_scope", `${path}.scope`);
    const fields = new Set(actual.columns.map((field) => field.column));
    const found = new Set<string>();
    for (const [j, field] of table.fields.entries()) {
      const fieldPath = `${path}.fields.${j}`;
      if (found.has(field.column)) add("duplicate_field", fieldPath);
      found.add(field.column);
      if (!fields.has(field.column)) add("unknown_field", fieldPath);
      if (field.decision.action === "unreviewed")
        add("unreviewed_field", fieldPath);
      if (
        table.scope.kind === "not_subject_data" &&
        !["unreviewed", "not_subject_data"].includes(field.decision.action)
      )
        add("conflicting_scope", fieldPath);
    }
    for (const field of fields)
      if (!found.has(field)) add("missing_field", `${path}.fields:${field}`);
  }
  for (const relation of expected.keys())
    if (!seen.has(relation)) add("missing_table", `tables:${relation}`);
  const surfaces = new Set<string>();
  for (const [i, item] of policy.external_surfaces.entries()) {
    const path = `external_surfaces.${i}`;
    if (surfaces.has(item.surface)) add("duplicate_surface", path);
    surfaces.add(item.surface);
    if (item.decision.action === "unreviewed") add("unreviewed_surface", path);
  }
  for (const surface of retentionSurfaces)
    if (!surfaces.has(surface))
      add("missing_surface", `external_surfaces:${surface}`);
  return { coverage_complete: issues.length === 0, issues, policy };
}
