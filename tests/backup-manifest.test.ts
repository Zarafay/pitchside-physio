import { it, expect, afterAll } from "vitest";
import { pool } from "../apps/api/src/db.ts";
import {
  readBackupManifest,
  backupManifestDifferences,
} from "../scripts/lib/backup-manifest.ts";
const fixture = "private.backup_manifest_fixture";
const relation = (m: any) =>
  m.relations.find((r: any) => r.relation === fixture);
afterAll(() => pool.end());
it("discovers new relations, compares every row including duplicates, and hashes sensitive content", async () => {
  const c = await pool.connect();
  try {
    await c.query("begin isolation level repeatable read");
    await c.query(`create table ${fixture}(value jsonb not null,secret bytea)`);
    await c.query(
      `insert into ${fixture} values('{"field":"PRIVATE_SYNTHETIC_CONTENT"}',decode('0102','hex')),('{"field":"duplicate"}',null),('{"field":"duplicate"}',null)`,
    );
    const first = await readBackupManifest(c);
    expect(relation(first).rows).toBe("3");
    expect(JSON.stringify(first)).not.toContain("PRIVATE_SYNTHETIC_CONTENT");
    expect(relation(first).data_sha256).toMatch(/^[a-f0-9]{64}$/);
    await c.query(
      `update ${fixture} set secret=decode('0304','hex') where secret is not null`,
    );
    const changed = await readBackupManifest(c);
    expect(relation(changed).rows).toBe("3");
    expect(relation(changed).data_sha256).not.toBe(relation(first).data_sha256);
    expect(backupManifestDifferences(first, changed)).toContain(
      "relation:" + fixture,
    );
    await c.query(
      `delete from ${fixture} where ctid in(select ctid from ${fixture} where secret is null limit 1)`,
    );
    const fewer = await readBackupManifest(c);
    expect(relation(fewer).rows).toBe("2");
    expect(relation(fewer).data_sha256).not.toBe(relation(changed).data_sha256);
  } finally {
    await c.query("rollback");
    c.release();
  }
}, 30000);
it("treats row order and session rendering settings consistently", async () => {
  const c = await pool.connect();
  try {
    await c.query("begin isolation level repeatable read");
    await c.query(`create table ${fixture}(value text,at timestamptz)`);
    await c.query(
      `insert into ${fixture} values('a','2030-01-01T00:00:00Z'),('b','2030-01-02T00:00:00Z')`,
    );
    const first = await readBackupManifest(c);
    await c.query(`truncate ${fixture}`);
    await c.query(
      `insert into ${fixture} values('b','2030-01-02T00:00:00Z'),('a','2030-01-01T00:00:00Z')`,
    );
    await c.query("set local timezone='Pacific/Auckland'");
    await c.query("set local search_path=public");
    const second = await readBackupManifest(c);
    expect(backupManifestDifferences(first, second)).toEqual([]);
  } finally {
    await c.query("rollback");
    c.release();
  }
}, 30000);
it("detects changed column defaults, constraints, indexes, RLS policies, grants and ownership without row changes", async () => {
  const c = await pool.connect();
  try {
    await c.query("begin isolation level repeatable read");
    await c.query(`create table ${fixture}(value integer default 1)`);
    let previous = await readBackupManifest(c);
    for (const sql of [
      `alter table ${fixture} alter value set default 2`,
      `alter table ${fixture} add check(value>0)`,
      `create index backup_manifest_fixture_value on ${fixture}(value)`,
      `alter table ${fixture} enable row level security`,
      `create policy fixture_read on ${fixture} for select to authenticated using(value=1)`,
      `grant select(value) on ${fixture} to authenticated`,
      `grant create on schema private to authenticated; alter table ${fixture} owner to authenticated`,
    ]) {
      await c.query(sql);
      const next = await readBackupManifest(c);
      expect(relation(next).data_sha256).toBe(relation(previous).data_sha256);
      expect(relation(next).schema_sha256).not.toBe(
        relation(previous).schema_sha256,
      );
      previous = next;
    }
  } finally {
    await c.query("rollback");
    c.release();
  }
}, 30000);
it("detects function body and access changes, sequence definitions and new enum types", async () => {
  const c = await pool.connect();
  try {
    await c.query("begin isolation level repeatable read");
    let previous = await readBackupManifest(c);
    for (const [sql, key] of [
      [
        "create function private.backup_manifest_fixture_fn() returns integer language sql as 'select 1'",
        "functions",
      ],
      [
        "create or replace function private.backup_manifest_fixture_fn() returns integer language sql as 'select 2'",
        "functions",
      ],
      [
        "revoke all on function private.backup_manifest_fixture_fn() from public",
        "functions",
      ],
      ["create sequence private.backup_manifest_fixture_seq", "sequences"],
      [
        "alter sequence private.backup_manifest_fixture_seq increment by 3",
        "sequences",
      ],
      [
        "create type private.backup_manifest_fixture_enum as enum('one','two')",
        "types",
      ],
    ]) {
      await c.query(sql);
      const next = await readBackupManifest(c);
      expect(backupManifestDifferences(previous, next)).toContain(
        "manifest." + key,
      );
      previous = next;
    }
  } finally {
    await c.query("rollback");
    c.release();
  }
}, 30000);
it("compares restore-discovered relation inventory instead of silently ignoring new or missing tables", async () => {
  const c = await pool.connect();
  try {
    await c.query("begin isolation level repeatable read");
    const before = await readBackupManifest(c);
    await c.query(`create table ${fixture}(value integer)`);
    const after = await readBackupManifest(c);
    expect(backupManifestDifferences(before, after)).toContain(
      "relation:" + fixture,
    );
    expect(backupManifestDifferences(after, before)).toContain(
      "relation:" + fixture,
    );
  } finally {
    await c.query("rollback");
    c.release();
  }
}, 30000);
