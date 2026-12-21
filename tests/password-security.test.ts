import { afterAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import {
  authAdmin,
  createAuthClient,
  activeSession,
} from "../apps/api/src/auth.ts";
import { pool, transaction } from "../apps/api/src/db.ts";
import { processEvents } from "../apps/api/src/events.ts";
import { totp } from "./helpers/totp.ts";

const created: string[] = [];
async function account() {
  const email = `atomic-password-${randomUUID()}@example.test`,
    password = "AtomicSynthetic!2026";
  const result = await authAdmin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
  });
  expect(result.error).toBeNull();
  const id = result.data.user!.id;
  created.push(id);
  await pool.query(
    "insert into public.profiles(id,email,full_name,profession) values($1,$2,'Synthetic password audit','Club organiser')",
    [id, email],
  );
  const client = createAuthClient();
  const login = await client.auth.signInWithPassword({ email, password });
  expect(login.error).toBeNull();
  return { id, email, password, client, session: login.data.session! };
}
afterAll(async () => {
  for (const id of created) {
    await transaction(async (db) => {
      await db.query(
        "select id from private.outbox where resource_id=$1 for update",
        [id],
      );
      await db.query("delete from private.deliveries where user_id=$1", [id]);
      await db.query("delete from public.notifications where user_id=$1", [id]);
      await db.query("delete from private.outbox where resource_id=$1", [id]);
      await db.query("delete from private.audit where resource_id=$1", [id]);
      await db.query("delete from public.profiles where id=$1", [id]);
    });
    await authAdmin.auth.admin.deleteUser(id);
  }
  await pool.end();
});

describe("Atomic password security events", () => {
  it("captures a direct Auth password change, revokes sessions and preserves the verified authenticator", async () => {
    const a = await account();
    const factor = await a.client.auth.mfa.enroll({
      factorType: "totp",
      friendlyName: "Synthetic test factor",
    });
    expect(factor.error).toBeNull();
    const verified = await a.client.auth.mfa.challengeAndVerify({
      factorId: factor.data!.id,
      code: totp(factor.data!.totp.secret),
    });
    expect(verified.error).toBeNull();
    const oldToken = verified.data!.access_token;
    const other = await createAuthClient().auth.signInWithPassword({
      email: a.email,
      password: a.password,
    });
    expect(other.error).toBeNull();
    const changed = await a.client.auth.updateUser({
      password: "ChangedAtomic!2026",
    });
    expect(changed.error).toBeNull();
    expect(await activeSession(oldToken, a.id)).toBeNull();
    expect(
      await activeSession(other.data.session!.access_token, a.id),
    ).toBeNull();
    expect(
      (
        await createAuthClient().auth.refreshSession({
          refresh_token: other.data.session!.refresh_token,
        })
      ).error,
    ).toBeTruthy();
    expect(
      (
        await pool.query("select status from auth.mfa_factors where id=$1", [
          factor.data!.id,
        ])
      ).rows,
    ).toEqual([{ status: "verified" }]);
    const events = (
      await pool.query(
        "select actor_id,recipient_ids,metadata from private.outbox where resource_id=$1 and event_type='auth.password_changed'",
        [a.id],
      )
    ).rows;
    expect(events).toEqual([
      { actor_id: null, recipient_ids: [a.id], metadata: {} },
    ]);
    expect(
      (
        await pool.query(
          "select actor_id,detail from private.audit where resource_id=$1 and event='auth.password_changed'",
          [a.id],
        )
      ).rows,
    ).toEqual([{ actor_id: null, detail: {} }]);
    await processEvents();
    await processEvents();
    const notifications = (
      await pool.query(
        "select n.id from public.notifications n join private.outbox o on o.id=n.event_id where n.user_id=$1 and o.event_type='auth.password_changed'",
        [a.id],
      )
    ).rows;
    expect(notifications).toHaveLength(1);
    expect(
      (
        await pool.query(
          "select channel from private.deliveries where notification_id=$1 and channel='email'",
          [notifications[0].id],
        )
      ).rows,
    ).toHaveLength(1);
    expect(
      (
        await createAuthClient().auth.signInWithPassword({
          email: a.email,
          password: "ChangedAtomic!2026",
        })
      ).error,
    ).toBeNull();
  });

  it("captures an Auth administrator password change without API callbacks or invented actor attribution", async () => {
    const a = await account();
    const result = await authAdmin.auth.admin.updateUserById(a.id, {
      password: "AdminChanged!2026",
    });
    expect(result.error).toBeNull();
    expect(await activeSession(a.session.access_token, a.id)).toBeNull();
    expect(
      (
        await pool.query(
          "select actor_id from private.outbox where resource_id=$1 and event_type='auth.password_changed'",
          [a.id],
        )
      ).rows,
    ).toEqual([{ actor_id: null }]);
    expect(
      (
        await createAuthClient().auth.signInWithPassword({
          email: a.email,
          password: "AdminChanged!2026",
        })
      ).error,
    ).toBeNull();
  });

  it("does not notify or revoke sessions for metadata edits or an unchanged stored password", async () => {
    const a = await account();
    expect(
      (
        await a.client.auth.updateUser({
          data: { test_label: "metadata only" },
        })
      ).error,
    ).toBeNull();
    await pool.query(
      "update auth.users set encrypted_password=encrypted_password where id=$1",
      [a.id],
    );
    expect(await activeSession(a.session.access_token, a.id)).not.toBeNull();
    expect(
      (
        await pool.query(
          "select id from private.outbox where resource_id=$1 and event_type='auth.password_changed'",
          [a.id],
        )
      ).rows,
    ).toHaveLength(0);
  });

  it("rolls back password and session changes when the security event cannot be recorded", async () => {
    const a = await account(),
      db = await pool.connect();
    try {
      await db.query("begin");
      await db.query("set local lock_timeout='2s'");
      // This test-only constraint exists only inside this rolled-back
      // transaction and rejects only this synthetic UUID. The brief schema
      // lock is bounded above and released by rollback.
      await db.query(
        `alter table private.outbox add constraint qa_password_event_failure check(resource_id is distinct from '${a.id}'::uuid) not valid`,
      );
      await expect(
        db.query(
          "update auth.users set encrypted_password='synthetic-uncommitted-password' where id=$1",
          [a.id],
        ),
      ).rejects.toMatchObject({ code: "23514" });
    } finally {
      await db.query("rollback");
      db.release();
    }
    expect(await activeSession(a.session.access_token, a.id)).not.toBeNull();
    expect(
      (
        await createAuthClient().auth.signInWithPassword({
          email: a.email,
          password: a.password,
        })
      ).error,
    ).toBeNull();
    expect(
      (
        await pool.query(
          "select id from private.outbox where resource_id=$1 and event_type='auth.password_changed'",
          [a.id],
        )
      ).rows,
    ).toHaveLength(0);
    expect(
      (
        await pool.query(
          "select id from private.audit where resource_id=$1 and event='auth.password_changed'",
          [a.id],
        )
      ).rows,
    ).toHaveLength(0);
  });
});
