import { verifyFixtureTotp } from "./helpers/totp.ts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import {
  authAdmin,
  createAuthClient,
  activeSession,
} from "../apps/api/src/auth.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
import { deleteLocalCaptures } from "./helpers/local-captures.ts";
import { mobileNotificationRoute } from "../packages/contracts/src/notification-route.ts";
const users: string[] = [],
  password = "SyntheticSessions!2026";
const sid = (token: string) =>
  JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString())
    .session_id;
async function login(email: string) {
  const r = await createAuthClient().auth.signInWithPassword({
    email,
    password,
  });
  expect(r.error).toBeNull();
  return { ...r.data.session!, id: sid(r.data.session!.access_token) };
}
async function account() {
  const email = `session-controls-${randomUUID()}@example.test`;
  const r = await authAdmin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
  });
  expect(r.error).toBeNull();
  const id = r.data.user!.id;
  users.push(id);
  await pool.query(
    "insert into public.profiles(id,email,full_name) values($1,$2,'Session controls QA')",
    [id, email],
  );
  return { id, email, session: await login(email) };
}
async function call(path: string, token?: string, body?: any) {
  const r = await fetch("http://127.0.0.1:4100/api/v1/me/sessions" + path, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, data: await r.json() };
}
async function revoke(a: Awaited<ReturnType<typeof account>>, target: string) {
  return call(`/${target}/revoke`, a.session.access_token, { password });
}
beforeAll(async () => {
  await waitForSharedIPBudget({ api: 60, auth: 0, mfa: 0 });
}, 65000);
it("requires sign-in and returns only minimal current-owner session fields", async () => {
  const a = await account(),
    b = await account(),
    second = await login(a.email);
  expect((await call("")).status).toBe(401);
  const r = await call("", a.session.access_token);
  expect(r.status).toBe(200);
  expect(r.data.has_more).toBe(false);
  expect(r.data.sessions.map((s: any) => s.id).sort()).toEqual(
    [a.session.id, second.id].sort(),
  );
  expect(r.data.sessions[0].current_session).toBe(true);
  expect(Object.keys(r.data.sessions[0]).sort()).toEqual([
    "current_session",
    "id",
    "refreshed_at",
    "started_at",
  ]);
  expect(JSON.stringify(r.data)).not.toContain(b.session.id);
});
it("rejects wrong password, current session and extra actor fields without revocation", async () => {
  const a = await account(),
    other = await login(a.email);
  expect(
    (
      await call(`/${other.id}/revoke`, a.session.access_token, {
        password: "wrong-password",
      })
    ).status,
  ).toBe(403);
  expect((await revoke(a, a.session.id)).status).toBe(400);
  expect(
    (
      await call(`/${other.id}/revoke`, a.session.access_token, {
        password,
        user_id: randomUUID(),
      })
    ).status,
  ).toBe(400);
  expect(await activeSession(other.access_token, a.id)).not.toBeNull();
  expect(
    await rows(pool, "select id from private.outbox where resource_id=$1", [
      a.id,
    ]),
  ).toHaveLength(0);
});
it("revokes exactly the selected sign-in, blocks stale API/Data API/refresh access and sends one owner receipt", async () => {
  const a = await account(),
    other = await login(a.email),
    untouched = await login(a.email);
  await pool.query(
    "update public.profiles set notifications='{" +
      '"discovery":false,"messages":false,"push":false' +
      "}'::jsonb where id=$1",
    [a.id],
  );
  const r = await revoke(a, other.id);
  expect(r.status).toBe(200);
  expect(r.data.revoked).toBe(true);
  expect(await activeSession(other.access_token, a.id)).toBeNull();
  expect(await activeSession(a.session.access_token, a.id)).not.toBeNull();
  expect(await activeSession(untouched.access_token, a.id)).not.toBeNull();
  expect((await call("", other.access_token)).status).toBe(401);
  expect(
    (
      await createAuthClient().auth.refreshSession({
        refresh_token: other.refresh_token,
      })
    ).error,
  ).toBeTruthy();
  const direct = await fetch(
    process.env.SUPABASE_URL + "/rest/v1/profiles?id=eq." + a.id + "&select=id",
    {
      headers: {
        apikey: process.env.SUPABASE_ANON_KEY!,
        Authorization: `Bearer ${other.access_token}`,
      },
    },
  );
  expect(await direct.json()).toEqual([]);
  const events = await rows(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='auth.session_revoked'",
    [a.id],
  );
  expect(events).toHaveLength(1);
  expect(events[0].recipient_ids).toEqual([a.id]);
  expect(events[0].metadata).toEqual({});
  const delivered = await waitForNotificationCapture(events[0].id, a.id);
  expect(delivered.delivery.href).toBe("/settings");
  expect(mobileNotificationRoute(delivered.delivery.href)).toBe(
    "/profile/settings",
  );
  expect(delivered.delivery.body).toContain("password confirmation");
  expect(
    (
      await rows(
        pool,
        "select user_id from public.notifications where event_id=$1",
        [events[0].id],
      )
    ).map((x) => x.user_id),
  ).toEqual([a.id]);
  expect(
    await rows(
      pool,
      "select * from private.audit where resource_id=$1 and event='auth.session_revoked'",
      [a.id],
    ),
  ).toHaveLength(1);
}, 20000);
it("repeated and concurrent exact-target commands create only one receipt", async () => {
  const a = await account(),
    other = await login(a.email);
  const responses = await Promise.all([
    revoke(a, other.id),
    revoke(a, other.id),
  ]);
  expect(responses.map((r) => r.status)).toEqual([200, 200]);
  expect(responses.map((r) => r.data.revoked).sort()).toEqual([false, true]);
  expect((await revoke(a, other.id)).data.revoked).toBe(false);
  expect(
    await rows(
      pool,
      "select id from private.outbox where resource_id=$1 and event_type='auth.session_revoked'",
      [a.id],
    ),
  ).toHaveLength(1);
  expect(await activeSession(a.session.access_token, a.id)).not.toBeNull();
});
it("foreign and absent targets are indistinguishable and cannot end another account session", async () => {
  const a = await account(),
    b = await account();
  const foreign = await revoke(a, b.session.id),
    absent = await revoke(a, randomUUID());
  expect(foreign).toEqual(absent);
  expect(foreign.data.revoked).toBe(false);
  expect(await activeSession(b.session.access_token, b.id)).not.toBeNull();
  expect(
    await rows(pool, "select id from private.outbox where resource_id=$1", [
      a.id,
    ]),
  ).toHaveLength(0);
});
it("suspended accounts and staff without MFA cannot list or revoke sign-ins", async () => {
  const a = await account();
  await pool.query(
    "update public.profiles set verification_status='suspended' where id=$1",
    [a.id],
  );
  expect((await call("", a.session.access_token)).status).toBe(403);
  await pool.query(
    "update public.profiles set verification_status='pending',is_admin=true where id=$1",
    [a.id],
  );
  expect((await call("", a.session.access_token)).status).toBe(403);
  expect((await revoke(a, randomUUID())).status).toBe(403);
});
it("fresh database authority rejects revoked callers after request identification", async () => {
  const a = await account(),
    other = await login(a.email);
  await authAdmin.auth.admin.signOut(a.session.access_token, "local");
  await expect(
    pool.query("select private.revoke_owner_session($1,$2,$3)", [
      a.id,
      a.session.id,
      other.id,
    ]),
  ).rejects.toMatchObject({ code: "42501" });
  expect(await activeSession(other.access_token, a.id)).not.toBeNull();
});
it("rolls back session deletion when the outbox receipt cannot commit", async () => {
  const a = await account(),
    other = await login(a.email),
    db = await pool.connect();
  try {
    await db.query("begin");
    await db.query("set local lock_timeout='2s'");
    await db.query(
      `alter table private.outbox add constraint qa_session_receipt_failure check(resource_id is distinct from '${a.id}'::uuid) not valid`,
    );
    await expect(
      db.query("select private.revoke_owner_session($1,$2,$3)", [
        a.id,
        a.session.id,
        other.id,
      ]),
    ).rejects.toMatchObject({ code: "23514" });
  } finally {
    await db.query("rollback");
    db.release();
  }
  expect(await activeSession(other.access_token, a.id)).not.toBeNull();
  expect(
    await rows(
      pool,
      "select id from private.audit where resource_id=$1 and event='auth.session_revoked'",
      [a.id],
    ),
  ).toHaveLength(0);
});
it("rechecks caller expiry after waiting for its session lock", async () => {
  const a = await account(),
    other = await login(a.email),
    db = await pool.connect();
  try {
    await db.query("begin");
    await db.query("select id from auth.sessions where id=$1 for update", [
      a.session.id,
    ]);
    const pending = pool.query(
      "select private.revoke_owner_session($1,$2,$3)",
      [a.id, a.session.id, other.id],
    );
    const rejected = expect(pending).rejects.toMatchObject({ code: "42501" });
    await db.query(
      "update auth.sessions set not_after=clock_timestamp()-interval '1 second' where id=$1",
      [a.session.id],
    );
    await db.query("commit");
    await rejected;
  } finally {
    await db.query("rollback");
    db.release();
  }
  expect(await activeSession(other.access_token, a.id)).not.toBeNull();
});
it("bounds list results and excludes expired sessions", async () => {
  const a = await account();
  await pool.query(
    "insert into auth.sessions(id,user_id,created_at,updated_at,aal) select gen_random_uuid(),$1,now(),now(),'aal1' from generate_series(1,102)",
    [a.id],
  );
  const expired = randomUUID();
  await pool.query(
    "insert into auth.sessions(id,user_id,created_at,updated_at,aal,not_after) values($1,$2,now(),now(),'aal1',now()-interval '1 minute')",
    [expired, a.id],
  );
  const r = await call("", a.session.access_token);
  expect(r.data.sessions).toHaveLength(100);
  expect(r.data.has_more).toBe(true);
  expect(r.data.sessions[0].id).toBe(a.session.id);
  expect(r.data.sessions.some((s: any) => s.id === expired)).toBe(false);
});
it("does not expose Auth tables or privileged helpers to browser roles", async () => {
  for (const role of ["anon", "authenticated"]) {
    for (const signature of [
      "private.owner_auth_sessions(uuid,uuid)",
      "private.revoke_owner_session(uuid,uuid,uuid)",
    ])
      expect(
        (await one(
          pool,
          "select has_function_privilege($1,$2,'EXECUTE') as permitted",
          [role, signature],
        ))!.permitted,
      ).toBe(false);
  }
  expect(
    (await one(
      pool,
      "select has_table_privilege('pitchside_api','auth.sessions','SELECT') as permitted",
    ))!.permitted,
  ).toBe(false);
  expect(
    (await one(
      pool,
      "select has_function_privilege('pitchside_api','private.revoke_owner_session(uuid,uuid,uuid)','EXECUTE') as permitted",
    ))!.permitted,
  ).toBe(true);
});
it("limits repeated password-confirmation attempts by account", async () => {
  const a = await account(),
    other = await login(a.email);
  for (let i = 0; i < 5; i++)
    expect(
      (
        await call(`/${other.id}/revoke`, a.session.access_token, {
          password: "wrong-password",
        })
      ).status,
    ).toBe(403);
  expect((await revoke(a, other.id)).status).toBe(429);
  expect(await activeSession(other.access_token, a.id)).not.toBeNull();
});
it("requires fresh token assurance and allows a verified MFA administrator to end another sign-in", async () => {
  const a = await account(),
    client = createAuthClient();
  const logged = await client.auth.signInWithPassword({
    email: a.email,
    password,
  });
  expect(logged.error).toBeNull();
  const oldToken = logged.data.session!.access_token;
  const factor = await client.auth.mfa.enroll({
    factorType: "totp",
    friendlyName: "Session controls QA",
  });
  expect(factor.error).toBeNull();
  const verified = await verifyFixtureTotp(
    client.auth.mfa,
    factor.data!.id,
    factor.data!.totp.secret,
  );
  await pool.query("update public.profiles set is_admin=true where id=$1", [
    a.id,
  ]);
  expect((await call("", oldToken)).status).toBe(403);
  a.session = {
    ...a.session,
    access_token: verified.access_token,
    refresh_token: verified.refresh_token,
    id: sid(verified.access_token),
  };
  expect((await call("", a.session.access_token)).status).toBe(200);
  const other = await login(a.email);
  const result = await revoke(a, other.id);
  expect(result.status).toBe(200);
  expect(result.data.revoked).toBe(true);
  expect(await activeSession(a.session.access_token, a.id)).not.toBeNull();
});
afterAll(async () => {
  const captures = new Set<string>();
  await transaction(async (db) => {
    await db.query(
      "select id from private.outbox where resource_id=any($1::uuid[]) for update",
      [users],
    );
    for (const d of await rows(
      db,
      "select d.* from private.deliveries d where d.user_id=any($1::uuid[]) and d.smtp_message_id is not null",
      [users],
    )) {
      const found = await findLocalCapture(d);
      if (found.outcome === "matched") captures.add(found.capture_id);
    }
    await db.query(
      "delete from private.deliveries where user_id=any($1::uuid[])",
      [users],
    );
    await db.query(
      "delete from public.notifications where user_id=any($1::uuid[])",
      [users],
    );
    await db.query(
      "delete from private.outbox where resource_id=any($1::uuid[])",
      [users],
    );
    await db.query(
      "delete from private.audit where resource_id=any($1::uuid[])",
      [users],
    );
    await db.query("delete from public.profiles where id=any($1::uuid[])", [
      users,
    ]);
  });
  for (const id of users)
    expect((await authAdmin.auth.admin.deleteUser(id)).error).toBeNull();
  await deleteLocalCaptures(captures);
  await pool.end();
});
