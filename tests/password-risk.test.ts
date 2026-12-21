import { beforeAll, afterAll, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import {
  authAdmin,
  createAuthClient,
  activeSession,
} from "../apps/api/src/auth.ts";
import { confirmPassword } from "../apps/api/src/confirm-password.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
import { deleteLocalCaptures } from "./helpers/local-captures.ts";
import { mobileNotificationRoute } from "../packages/contracts/src/notification-route.ts";
const users: string[] = [],
  password = "RiskSynthetic!2026";
async function account(verified = true) {
  const email = `risk-${randomUUID()}@example.test`;
  const r = await authAdmin.auth.admin.createUser({
    email,
    password,
    email_confirm: verified,
  });
  expect(r.error).toBeNull();
  const id = r.data.user!.id;
  users.push(id);
  await pool.query(
    "insert into public.profiles(id,email,full_name,profession) values($1,$2,'Risk signal QA','Club organiser')",
    [id, email],
  );
  return { id, email };
}
async function check(id: string, valid: boolean) {
  return one(pool, "select private.password_risk_hook($1::jsonb) as result", [
    JSON.stringify({ user_id: id, valid }),
  ]);
}
async function failures(id: string, n = 5) {
  for (let i = 0; i < n; i++) await check(id, false);
}
const events = (id: string) =>
  rows(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='auth.suspicious_session'",
    [id],
  );
async function login(email: string, secret = password) {
  return createAuthClient().auth.signInWithPassword({
    email,
    password: secret,
  });
}
async function apiLogin(email: string, secret = password) {
  const r = await fetch("http://127.0.0.1:4100/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: secret, native: true }),
  });
  return { status: r.status, body: await r.json() };
}
beforeAll(async () => {
  await waitForSharedIPBudget({ api: 30, auth: 20, mfa: 0 });
}, 65000);
it("runs through direct Supabase Auth and produces one owner-only inbox/local-email signal after real failures and valid password", async () => {
  const a = await account(),
    b = await account();
  for (let i = 0; i < 5; i++)
    expect((await login(a.email, "WrongPassword!2026")).error?.code).toBe(
      "invalid_credentials",
    );
  expect(
    (await one(
      pool,
      "select failed_checks from private.password_risk_state where user_id=$1",
      [a.id],
    ))!.failed_checks,
  ).toBe(5);
  expect(await events(a.id)).toHaveLength(0);
  expect((await login(a.email)).error).toBeNull();
  const emitted = await events(a.id);
  expect(emitted).toHaveLength(1);
  expect(emitted[0].recipient_ids).toEqual([a.id]);
  expect(emitted[0].actor_id).toBeNull();
  expect(emitted[0].metadata).toEqual({
    reason: "valid_password_after_failed_checks",
    failed_checks: 5,
    window_seconds: 900,
    policy_version: "draft-password-risk-v1",
  });
  const capture = await waitForNotificationCapture(emitted[0].id, a.id);
  expect(capture.delivery.href).toBe("/settings");
  expect(capture.delivery.body).toContain(
    "does not confirm unauthorised access",
  );
  expect(mobileNotificationRoute(capture.delivery.href)).toBe(
    "/profile/settings",
  );
  expect(
    await rows(
      pool,
      "select id from public.notifications where event_id=$1 and user_id=$2",
      [emitted[0].id, b.id],
    ),
  ).toHaveLength(0);
  expect(JSON.stringify(emitted)).not.toContain(password);
}, 20000);
it("keeps ordinary successful API login silent and detects the same signal on the API path", async () => {
  const a = await account();
  expect((await apiLogin(a.email)).status).toBe(200);
  expect(
    await one(
      pool,
      "select * from private.password_risk_state where user_id=$1",
      [a.id],
    ),
  ).toBeUndefined();
  for (let i = 0; i < 5; i++)
    expect((await apiLogin(a.email, "WrongPassword!2026")).status).toBe(401);
  expect((await apiLogin(a.email)).status).toBe(200);
  expect(await events(a.id)).toHaveLength(1);
});
it("does not alert for failed checks alone or a below-threshold success and resets the sequence", async () => {
  const a = await account();
  await failures(a.id, 4);
  expect(await events(a.id)).toHaveLength(0);
  await check(a.id, true);
  expect(await events(a.id)).toHaveLength(0);
  expect(
    (await one(
      pool,
      "select failed_checks from private.password_risk_state where user_id=$1",
      [a.id],
    ))!.failed_checks,
  ).toBe(0);
  await failures(a.id, 4);
  await check(a.id, true);
  expect(await events(a.id)).toHaveLength(0);
});
it("expires the failure window and starts a new bounded sequence", async () => {
  const a = await account();
  await failures(a.id);
  await pool.query(
    "update private.password_risk_state set window_started_at=clock_timestamp()-interval '16 minutes' where user_id=$1",
    [a.id],
  );
  await check(a.id, true);
  expect(await events(a.id)).toHaveLength(0);
  await pool.query(
    "update private.password_risk_state set failed_checks=1000,window_started_at=clock_timestamp()-interval '16 minutes' where user_id=$1",
    [a.id],
  );
  await check(a.id, false);
  expect(
    (await one(
      pool,
      "select failed_checks from private.password_risk_state where user_id=$1",
      [a.id],
    ))!.failed_checks,
  ).toBe(1);
});
it("coalesces concurrent successes and applies cooldown without blocking valid checks", async () => {
  const a = await account();
  await failures(a.id);
  await Promise.all([check(a.id, true), check(a.id, true), check(a.id, true)]);
  expect(await events(a.id)).toHaveLength(1);
  await failures(a.id);
  expect((await check(a.id, true))!.result).toEqual({ decision: "continue" });
  expect(await events(a.id)).toHaveLength(1);
  await pool.query(
    "update private.password_risk_state set last_alert_at=clock_timestamp()-interval '25 hours' where user_id=$1",
    [a.id],
  );
  await failures(a.id);
  await check(a.id, true);
  expect(await events(a.id)).toHaveLength(2);
});
it("bounds repeated failures and preserves atomic state when alert persistence fails", async () => {
  const a = await account();
  await failures(a.id);
  await pool.query(
    "update private.password_risk_state set failed_checks=1000 where user_id=$1",
    [a.id],
  );
  await check(a.id, false);
  expect(
    (await one(
      pool,
      "select failed_checks from private.password_risk_state where user_id=$1",
      [a.id],
    ))!.failed_checks,
  ).toBe(1000);
  const db = await pool.connect();
  try {
    await db.query("begin");
    await db.query("set local lock_timeout='2s'");
    await db.query(
      `alter table private.outbox add constraint qa_risk_receipt_rollback check(resource_id is distinct from '${a.id}'::uuid) not valid`,
    );
    await expect(
      db.query("select private.password_risk_hook($1)", [
        JSON.stringify({ user_id: a.id, valid: true }),
      ]),
    ).rejects.toMatchObject({ code: "23514" });
  } finally {
    await db.query("rollback");
    db.release();
  }
  expect(
    await one(
      pool,
      "select failed_checks,last_alert_at from private.password_risk_state where user_id=$1",
      [a.id],
    ),
  ).toMatchObject({ failed_checks: 1000, last_alert_at: null });
  expect(await events(a.id)).toHaveLength(0);
});
it("returns service-unavailable, not wrong-password, when the real Auth hook cannot persist its alert", async () => {
  const a = await account();
  await failures(a.id);
  try {
    await pool.query(
      `alter table private.outbox add constraint qa_risk_live_failure check(resource_id is distinct from '${a.id}'::uuid) not valid`,
    );
    const result = await apiLogin(a.email);
    expect(result.status).toBe(503);
    expect(result.body.error).toBe(
      "Sign-in service is unavailable. Please try again.",
    );
    expect(result.body.session).toBeUndefined();
    expect(await events(a.id)).toHaveLength(0);
  } finally {
    await pool.query(
      "alter table private.outbox drop constraint if exists qa_risk_live_failure",
    );
  }
  expect((await apiLogin(a.email)).status).toBe(200);
  expect(await events(a.id)).toHaveLength(1);
});
it("uses the same Auth signal for password confirmation without replacing or retaining its temporary session", async () => {
  const a = await account(),
    original = await login(a.email);
  expect(original.error).toBeNull();
  await failures(a.id);
  const u = await one(pool, "select * from public.profiles where id=$1", [
    a.id,
  ]);
  await confirmPassword(
    { ...u, auth_email: a.email, auth_email_verified: true } as any,
    password,
  );
  expect(await events(a.id)).toHaveLength(1);
  expect(
    await activeSession(original.data.session!.access_token, a.id),
  ).not.toBeNull();
  expect(
    await rows(pool, "select id from auth.sessions where user_id=$1", [a.id]),
  ).toHaveLength(1);
});
it("ignores unverified, suspended, closed and unknown accounts and clears transient state on closure", async () => {
  const unverified = await account(false),
    suspended = await account(),
    closed = await account();
  await pool.query(
    "update public.profiles set verification_status='suspended' where id=$1",
    [suspended.id],
  );
  await failures(closed.id);
  await pool.query(
    "update public.profiles set account_state='closed' where id=$1",
    [closed.id],
  );
  for (const id of [unverified.id, suspended.id, closed.id, randomUUID()]) {
    await check(id, false);
    await check(id, true);
    expect(
      await one(
        pool,
        "select * from private.password_risk_state where user_id=$1",
        [id],
      ),
    ).toBeUndefined();
    expect(await events(id)).toHaveLength(0);
  }
});
it("cleans expired transient state while retaining live failure/cooldown windows", async () => {
  const expired = await account(),
    active = await account();
  await failures(expired.id);
  await failures(active.id);
  await pool.query(
    "update private.password_risk_state set updated_at=clock_timestamp()-interval '25 hours',window_started_at=clock_timestamp()-interval '25 hours' where user_id=$1",
    [expired.id],
  );
  await pool.query("select private.prune_password_risk()");
  expect(
    await one(
      pool,
      "select * from private.password_risk_state where user_id=$1",
      [expired.id],
    ),
  ).toBeUndefined();
  expect(
    await one(
      pool,
      "select * from private.password_risk_state where user_id=$1",
      [active.id],
    ),
  ).toBeTruthy();
});
it("accepts observations only through the Auth role and denies browser/runtime signal forgery or state access", async () => {
  for (const role of ["anon", "authenticated", "pitchside_api"]) {
    expect(
      (await one(
        pool,
        "select has_function_privilege($1,'private.password_risk_hook(jsonb)','EXECUTE') allowed",
        [role],
      ))!.allowed,
    ).toBe(false);
    for (const table of [
      "private.password_risk_state",
      "private.password_risk_policy",
    ])
      expect(
        (await one(
          pool,
          "select has_table_privilege($1,$2,'SELECT,INSERT,UPDATE,DELETE') allowed",
          [role, table],
        ))!.allowed,
      ).toBe(false);
  }
  expect(
    (await one(
      pool,
      "select has_function_privilege('supabase_auth_admin','private.password_risk_hook(jsonb)','EXECUTE') allowed",
    ))!.allowed,
  ).toBe(true);
  expect(
    (await one(
      pool,
      "select has_function_privilege('pitchside_api','private.prune_password_risk()','EXECUTE') allowed",
    ))!.allowed,
  ).toBe(true);
});
it("rejects malformed hook claims instead of treating string false as valid", async () => {
  const a = await account();
  for (const value of [
    { user_id: a.id, valid: "false" },
    { user_id: a.id },
    { valid: true },
    { user_id: "invalid", valid: true },
  ])
    await expect(
      pool.query("select private.password_risk_hook($1)", [
        JSON.stringify(value),
      ]),
    ).rejects.toBeTruthy();
  expect(await events(a.id)).toHaveLength(0);
});
it("evaluates the window after a contended source-row lock", async () => {
  const a = await account();
  await failures(a.id);
  const db = await pool.connect();
  try {
    await db.query("begin");
    const blocker = (await db.query("select pg_backend_pid() pid")).rows[0].pid;
    await db.query(
      "update private.password_risk_state set window_started_at=clock_timestamp()-interval '899.5 seconds' where user_id=$1",
      [a.id],
    );
    const pending = check(a.id, true);
    await expect
      .poll(
        async () =>
          Number(
            (await one(
              pool,
              "select count(*) n from pg_stat_activity where $1=any(pg_blocking_pids(pid)) and query like '%private.password_risk_hook%'",
              [blocker],
            ))!.n,
          ),
        { timeout: 3000, interval: 50 },
      )
      .toBeGreaterThan(0);
    await db.query("select pg_sleep(0.7)");
    await db.query("commit");
    await pending;
    expect(await events(a.id)).toHaveLength(0);
  } finally {
    await db.query("rollback");
    db.release();
  }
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
      "select * from private.deliveries where user_id=any($1::uuid[]) and smtp_message_id is not null",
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
