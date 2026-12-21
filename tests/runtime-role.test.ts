import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import { parse } from "dotenv";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { pool } from "../apps/api/src/db.ts";
import { assertProjectDatabase } from "../apps/api/src/db-identity.ts";
import { assertRuntimeRole } from "../apps/api/src/db-role.ts";

const runtime = new pg.Pool({
  connectionString: parse(fs.readFileSync(".env.local")).DATABASE_URL,
  onConnect: async (c) => {
    await assertProjectDatabase(c);
    await assertRuntimeRole(c);
  },
});
beforeAll(async () => {
  await runtime.query("select 1");
});
afterAll(async () => {
  await runtime.end();
  await pool.end();
});
async function denied(sql: string) {
  const c = await runtime.connect();
  try {
    await c.query("begin");
    await expect(c.query(sql)).rejects.toMatchObject({ code: "42501" });
  } finally {
    await c.query("rollback");
    c.release();
  }
}

describe("Restricted database runtime", () => {
  it("uses a non-owner role without superuser, role-management or RLS-bypass powers", async () => {
    const role = (
      await runtime.query(
        "select current_user as name,rolsuper,rolcreatedb,rolcreaterole,rolbypassrls,rolreplication from pg_roles where rolname=current_user",
      )
    ).rows[0];
    expect(role).toEqual({
      name: "pitchside_api",
      rolsuper: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolbypassrls: false,
      rolreplication: false,
    });
    expect(
      (
        await runtime.query(
          "select count(*)::int n from pg_class where relowner=(select oid from pg_roles where rolname=current_user)",
        )
      ).rows[0].n,
    ).toBe(0);
    const c = await pool.connect();
    try {
      await expect(assertRuntimeRole(c)).rejects.toMatchObject({
        code: "UNSAFE_RUNTIME_ROLE",
      });
    } finally {
      c.release();
    }
  });

  it("denies durable DDL, migration mutation, role escalation and protected ledger/audit edits", async () => {
    await denied(
      `create table public.qa_forbidden_${randomUUID().replaceAll("-", "")}(id int)`,
    );
    await denied("alter table public.jobs add column qa_forbidden int");
    await denied("set role postgres");
    await denied(
      "update private.applied_migrations set applied_at=now() where false",
    );
    await denied("delete from private.audit where false");
    await denied("update private.audit set detail='{}' where false");
    await denied("delete from private.outbox where false");
    await denied("delete from public.bookings where false");
    await denied("update public.profiles set is_admin=true where false");
    await denied("update public.profiles set is_practitioner=true where false");
    await denied(
      "update public.profiles set email='forbidden@example.test' where false",
    );
    const safeEdit = await runtime.connect();
    try {
      await safeEdit.query("begin");
      const profile = (
        await safeEdit.query(
          "select id from public.profiles limit 1 for update",
        )
      ).rows[0];
      expect(
        (
          await safeEdit.query(
            "update public.profiles set bio='Synthetic role check' where id=$1",
            [profile.id],
          )
        ).rowCount,
      ).toBe(1);
    } finally {
      await safeEdit.query("rollback");
      safeEdit.release();
    }
    await denied("update public.payments set amount=0 where false");
    await denied("delete from public.payments where false");
  });

  it("can read only narrow Auth projections and cannot read or mutate Auth secrets", async () => {
    await denied("select encrypted_password from auth.users limit 0");
    await denied("select token from auth.refresh_tokens limit 0");
    await denied("select secret from auth.mfa_factors limit 0");
    await denied("delete from auth.sessions where false");
    await denied("select private.handle_pitchside_password_change()");
    const uid = randomUUID();
    const factors = await runtime.query(
      "select * from private.account_mfa_factors($1)",
      [uid],
    );
    expect(factors.fields.map((f) => f.name)).toEqual([
      "id",
      "friendly_name",
      "factor_type",
      "status",
      "created_at",
    ]);
    const session = await runtime.query(
      "select * from private.active_auth_session($1,$2)",
      [randomUUID(), uid],
    );
    expect(session.fields.map((f) => f.name)).toEqual(["aal", "factor_status"]);
    expect(session.rows).toHaveLength(0);
    const exposed = (
      await pool.query(
        "select has_function_privilege('authenticated','private.account_mfa_factors(uuid)','EXECUTE') as factors,pg_has_role('authenticated','pitchside_api','MEMBER') as member",
      )
    ).rows[0];
    expect(exposed).toEqual({ factors: false, member: false });
  });

  it("can run a worker cycle with runtime credentials while refusing admin context", () => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PITCHSIDE_DB_CONTEXT: "runtime",
    };
    delete env.DATABASE_URL;
    expect(() =>
      execFileSync(
        process.execPath,
        ["--import", "tsx", "apps/api/src/worker.ts"],
        { env, stdio: ["ignore", "pipe", "pipe"], timeout: 15000 },
      ),
    ).not.toThrow();
    let failure: any;
    try {
      execFileSync(
        process.execPath,
        ["--import", "tsx", "apps/api/src/worker.ts"],
        {
          env: { ...env, PITCHSIDE_DB_CONTEXT: "admin" },
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 15000,
        },
      );
    } catch (e) {
      failure = e;
    }
    expect(failure?.status).toBe(1);
    expect(failure.stderr.toString()).toContain(
      "cannot run with the administrative database context",
    );
    // Import wrappers must not bypass the entry module's context check.
    let wrapped: any;
    try {
      execFileSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "--input-type=module",
          "-e",
          'import "./apps/api/src/worker.ts"',
        ],
        {
          env: { ...env, PITCHSIDE_DB_CONTEXT: "admin" },
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 15000,
        },
      );
    } catch (e) {
      wrapped = e;
    }
    expect(wrapped?.status).toBe(1);
    expect(wrapped.stderr.toString()).toContain(
      "cannot run with the administrative database context",
    );
  }, 20000);

  it("serves the running API through restricted connections and preserves client RLS", async () => {
    expect((await fetch("http://127.0.0.1:4100/api/health")).status).toBe(200);
    const live = (
      await pool.query(
        "select distinct usename from pg_stat_activity where application_name='pitchside-runtime'",
      )
    ).rows;
    expect(live).toEqual([{ usename: "pitchside_api" }]);
    const policies = (
      await pool.query(
        "select count(*)::int n from pg_policies where schemaname='public' and policyname='runtime_access' and roles=array['pitchside_api']::name[]",
      )
    ).rows[0];
    expect(policies.n).toBe(19);
    expect(
      (await runtime.query("select count(*)::int n from public.jobs")).rows[0]
        .n,
    ).toBeGreaterThan(0);
  });
});
