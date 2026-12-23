import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, expect, it } from "vitest";
import { authAdmin, createAuthClient } from "../apps/api/src/auth.ts";
import { pool } from "../apps/api/src/db.ts";
import { passwordLogin } from "../apps/api/src/workspace-session.ts";
import { verifyFixtureTotp } from "./helpers/totp.ts";

const api =
  "http://127.0.0.1:" +
  Number(process.env.PITCHSIDE_TEST_API_PORT || 4100) +
  "/api";
afterAll(async () => {
  await pool.end();
});

it.each(["otp", "recovery", "magiclink", "anonymous"])(
  "does not grant administrator login for sessions using %s",
  (method) => {
    expect(passwordLogin({ aal: "aal1", amr: [{ method }] }, "aal1")).toBe(
      false,
    );
  },
);

it("distinguishes a current password login from a stale pre-upgrade token", () => {
  const login = { aal: "aal1", amr: [{ method: "password" }] };
  expect(passwordLogin(login, "aal1")).toBe(true);
  expect(passwordLogin(login, "aal2")).toBe(false);
  expect(passwordLogin({ aal: "aal1" }, "aal1")).toBe(false);
});

async function get(path: string, token: string) {
  return fetch(api + path, { headers: { authorization: "Bearer " + token } });
}

it.each(["admin", "staff", "ordinary"])(
  "enforces the %s password boundary on a fresh session",
  async (role) => {
    const health = await (await fetch(api + "/health")).json();
    expect(health.environment).toBe("local");
    const email = "workspace-" + randomUUID() + "@example.test";
    const password = randomBytes(32).toString("base64url") + "aA2!";
    const created = await authAdmin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });
    if (created.error) throw created.error;
    const id = created.data.user.id;
    try {
      await pool.query(
        "insert into public.profiles(id,email,full_name,is_admin,is_practitioner,verification_status) values($1,$2,'Workspace Test',$3,false,'verified')",
        [id, email, role === "admin"],
      );
      if (role === "staff")
        await pool.query(
          "insert into private.staff_access(user_id,permissions) values($1,array['finance'])",
          [id],
        );
      if (role !== "ordinary") {
        const client = createAuthClient();
        const first = await client.auth.signInWithPassword({ email, password });
        if (first.error) throw first.error;
        const factor = await client.auth.mfa.enroll({ factorType: "totp" });
        if (factor.error) throw factor.error;
        const verified = await verifyFixtureTotp(
          client.auth.mfa,
          factor.data.id,
          factor.data.totp.secret,
        );
        expect(
          (await get("/v1/admin", first.data.session.access_token)).status,
        ).toBe(403);
        expect(
          (await get("/v1/admin/finance/summary", verified.access_token))
            .status,
        ).toBe(200);
        expect(
          (await get("/v1/admin/directory", verified.access_token)).status,
        ).toBe(role === "admin" ? 200 : 403);
      }
      // Use a new password session, including when a factor is already enrolled.
      const login = await fetch(api + "/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password, native: true }),
      });
      expect(login.status).toBe(200);
      const token = (await login.json()).session.access_token;
      const me = await (await get("/v1/me", token)).json();
      expect(me.is_admin).toBe(role === "admin");
      expect(me.admin_mfa_required).toBe(role === "staff");
      expect(me.mfa_verified).toBe(false);
      expect(me.staff_permissions).toEqual([]);
      for (const path of [
        "/v1/admin",
        "/v1/admin/overview",
        "/v1/admin/directory",
        "/v1/admin/finance/summary",
        "/v1/admin/staff/" + id,
        "/v1/admin/queues/cases",
      ]) {
        expect((await get(path, token)).status, path).toBe(
          role === "admin" ? 200 : 403,
        );
      }
      if (role === "admin") {
        await pool.query(
          "update public.profiles set is_admin=false where id=$1",
          [id],
        );
        expect((await get("/v1/admin", token)).status).toBe(403);
      }
    } finally {
      await pool.query("delete from private.staff_access where user_id=$1", [
        id,
      ]);
      await pool.query(
        "delete from private.audit where actor_id=$1 and event='staff.protected_read'",
        [id],
      );
      await pool.query("delete from public.profiles where id=$1 and email=$2", [
        id,
        email,
      ]);
      const removed = await authAdmin.auth.admin.deleteUser(id);
      if (removed.error) throw removed.error;
    }
  },
  20000,
);
