import { afterAll, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { pool } from "../apps/api/src/db.ts";
import { readRetentionInventory } from "../apps/api/src/retention-inventory.ts";

afterAll(() => pool.end());

it("reads actual PostgreSQL FK column arrays and distinguishes owned references from unlinked identifiers", async () => {
  const inventory = await readRetentionInventory(pool);
  expect(inventory.account_rows_read).toBe(false);
  expect(inventory.read_only).toBe(true);
  expect(inventory.foreign_keys.length).toBeGreaterThan(0);
  const tables = new Map(
    inventory.tables.map((table) => [table.relation, table]),
  );
  for (const key of inventory.foreign_keys) {
    expect(Array.isArray(key.columns)).toBe(true);
    expect(Array.isArray(key.referenced_columns)).toBe(true);
    expect(key.columns.length).toBe(key.referenced_columns.length);
    const owner = tables.get(key.relation)!;
    for (const column of key.columns) {
      expect(owner.columns.some((field) => field.column === column)).toBe(true);
      expect(owner.unlinked_uuid_candidates).not.toContain(column);
    }
  }
  const reads = tables.get("private.message_reads")!;
  expect(reads.unlinked_uuid_candidates).toEqual([]);
  expect(
    reads.foreign_keys.find(
      (key) => key.referenced_relation === "public.messages",
    )?.columns,
  ).toEqual(["message_id"]);
  const outbox = tables.get("private.outbox")!;
  expect(outbox.unlinked_uuid_candidates).toContain("resource_id");
  expect(outbox.unstructured_candidates).toContain("metadata");
  // Association still grants no erasure authority.
  expect(
    inventory.tables.every((table) => table.erasure_decision === "unreviewed"),
  ).toBe(true);
});

it.each([
  { columns: "{user_id}", referenced_columns: ["id"] },
  { columns: ["user_id"], referenced_columns: "{id}" },
  { columns: [], referenced_columns: [] },
  { columns: ["user_id", "other_id"], referenced_columns: ["id"] },
  { columns: [42], referenced_columns: ["id"] },
  { columns: ["user_id"], referenced_columns: [null] },
])(
  "rejects malformed column metadata and rolls back instead of emitting an inventory: %j",
  async (key) => {
    const calls: string[] = [];
    const release = vi.fn();
    const client = {
      query: async (sql: string) => {
        calls.push(sql);
        return { rows: sql.includes("k.contype='f'") ? [key] : [] };
      },
      release,
    };
    const fake = { connect: async () => client } as unknown as Pool;
    await expect(readRetentionInventory(fake)).rejects.toThrow(
      "Invalid foreign-key column metadata",
    );
    expect(calls).toContain("rollback");
    expect(calls).not.toContain("commit");
    expect(release).toHaveBeenCalledOnce();
  },
);
