import { totp } from "./helpers/totp.ts";
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import {
  authAdmin,
  createAuthClient,
  activeSession,
} from "../apps/api/src/auth.ts";
import { pool, transaction } from "../apps/api/src/db.ts";
import { confirmPassword } from "../apps/api/src/confirm-password.ts";
import { emit, fanoutEventBatch } from "../apps/api/src/events.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { deleteLocalCaptures } from "./helpers/local-captures.ts";

const accounts: { id: string; tag: string }[] = [];
const captures = new Set<string>();
async function account() {
  const tag = randomUUID(),
    email = `identity-${tag}@example.test`,
    next = `identity-next-${tag}@example.test`,
    password = "IdentitySynthetic!2026";
  const result = await authAdmin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
  });
  expect(result.error).toBeNull();
  const id = result.data.user!.id;
  accounts.push({ id, tag });
  await pool.query(
    "insert into public.profiles(id,email,full_name,profession) values($1,$2,'Synthetic email identity','Club organiser')",
    [id, email],
  );
  const client = createAuthClient(),
    login = await client.auth.signInWithPassword({ email, password });
  expect(login.error).toBeNull();
  return {
    id,
    tag,
    email,
    next,
    password,
    client,
    session: login.data.session!,
  };
}
async function mailFor(tag: string) {
  const account = accounts.find((a) => a.tag === tag);
  if (account) {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const pending = await pool.query(
        `select 1 from private.auth_email_jobs j join private.auth_email_deliveries d on d.job_id=j.id
        where j.user_id=$1 and d.status in('queued','sending') and j.expires_at>clock_timestamp() limit 1`,
        [account.id],
      );
      if (!pending.rowCount) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  const found = await fetch(
    "http://127.0.0.1:55424/api/v1/search?" +
      new URLSearchParams({ query: tag, limit: "100" }),
  ).then((r) => r.json());
  const messages = [];
  for (const m of found.messages) {
    captures.add(m.ID);
    messages.push(
      await fetch("http://127.0.0.1:55424/api/v1/message/" + m.ID).then((r) =>
        r.json(),
      ),
    );
  }
  return messages;
}
function confirmation(mail: any) {
  const code = mail.HTML.match(
    /data-email-change-code[^>]*>\s*(\d{6})\s*</,
  )?.[1];
  expect(code).toBeTruthy();
  expect(mail.HTML).not.toContain("/auth/v1/verify?");
  return code as string;
}

async function snapshot(id: string) {
  return (
    await pool.query(
      "select u.email auth_email,p.email profile_email from auth.users u join public.profiles p on p.id=u.id where u.id=$1",
      [id],
    )
  ).rows[0];
}
async function changeEvents(id: string) {
  return (
    await pool.query(
      "select * from private.outbox where resource_id=$1 and event_type='auth.email_changed'",
      [id],
    )
  ).rows;
}
async function emailCall(
  a: Awaited<ReturnType<typeof account>>,
  path: string,
  body?: unknown,
) {
  const r = await fetch("http://127.0.0.1:4100/api/v1/me/email" + path, {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${a.session.access_token}`,
      "Content-Type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, body: await r.json() };
}
afterAll(async () => {
  for (const a of accounts) {
    await mailFor(a.tag);
    await transaction(async (db) => {
      await db.query(
        "select id from private.outbox where resource_id=$1 for update",
        [a.id],
      );
      await db.query("delete from private.deliveries where user_id=$1", [a.id]);
      await db.query("delete from public.notifications where user_id=$1", [
        a.id,
      ]);
      await db.query("delete from private.outbox where resource_id=$1", [a.id]);
      await db.query("delete from private.audit where resource_id=$1", [a.id]);
      await db.query("delete from public.profiles where id=$1", [a.id]);
      await db.query("delete from private.auth_email_jobs where user_id=$1", [
        a.id,
      ]);
    });
    expect((await authAdmin.auth.admin.deleteUser(a.id)).error).toBeNull();
  }
  await deleteLocalCaptures(captures);
  await pool.end();
});

describe("Verified Auth email identity synchronization", () => {
  for (const first of ["old", "new"])
    it(`requires both addresses (${first} first), synchronizes atomically and revokes existing sessions`, async () => {
      const a = await account();
      const second = await createAuthClient().auth.signInWithPassword({
        email: a.email,
        password: a.password,
      });
      expect(second.error).toBeNull();
      expect(
        (await a.client.auth.updateUser({ email: a.next })).error,
      ).toBeNull();
      const mails = await mailFor(a.tag);
      const old = mails.find((m) =>
          m.To.some((t: any) => t.Address === a.email),
        ),
        next = mails.find((m) => m.To.some((t: any) => t.Address === a.next));
      expect(old).toBeTruthy();
      expect(next).toBeTruthy();
      const links = [
        confirmation(first === "old" ? old : next),
        confirmation(first === "old" ? next : old),
      ];
      expect(await snapshot(a.id)).toEqual({
        auth_email: a.email,
        profile_email: a.email,
      });
      expect(await changeEvents(a.id)).toHaveLength(0);
      await createAuthClient().auth.verifyOtp({
        email: first === "old" ? a.email : a.next,
        token: links[0],
        type: "email_change",
      });
      expect(await snapshot(a.id)).toEqual({
        auth_email: a.email,
        profile_email: a.email,
      });
      expect(await activeSession(a.session.access_token, a.id)).not.toBeNull();
      expect(await changeEvents(a.id)).toHaveLength(0);
      await createAuthClient().auth.verifyOtp({
        email: first === "old" ? a.next : a.email,
        token: links[1],
        type: "email_change",
      });
      expect(await snapshot(a.id)).toEqual({
        auth_email: a.next,
        profile_email: a.next,
      });
      expect(await activeSession(a.session.access_token, a.id)).toBeNull();
      expect(
        await activeSession(second.data.session!.access_token, a.id),
      ).toBeNull();
      expect(
        (
          await createAuthClient().auth.refreshSession({
            refresh_token: second.data.session!.refresh_token,
          })
        ).error,
      ).toBeTruthy();
      const me = await fetch("http://127.0.0.1:4100/api/v1/me", {
        headers: { Authorization: `Bearer ${a.session.access_token}` },
      });
      expect(me.status).toBe(401);
      const events = await changeEvents(a.id);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        actor_id: null,
        recipient_ids: [a.id],
        metadata: {},
      });
      expect(
        (
          await pool.query(
            "select actor_id,detail from private.audit where resource_id=$1 and event='auth.email_changed'",
            [a.id],
          )
        ).rows,
      ).toEqual([{ actor_id: null, detail: {} }]);
      const fresh = await createAuthClient().auth.signInWithPassword({
        email: a.next,
        password: a.password,
      });
      expect(fresh.error).toBeNull();
      const freshMe = await fetch("http://127.0.0.1:4100/api/v1/me", {
        headers: {
          Authorization: `Bearer ${fresh.data.session!.access_token}`,
        },
      });
      expect(freshMe.status).toBe(200);
      const profile = await freshMe.json();
      expect(profile.email).toBe(a.next);
      expect(profile.auth_email).toBe(a.next);
      await expect(
        confirmPassword(profile, a.password),
      ).resolves.toBeUndefined();
      await createAuthClient().auth.verifyOtp({
        email: first === "old" ? a.email : a.next,
        token: links[0],
        type: "email_change",
      });
      await createAuthClient().auth.verifyOtp({
        email: first === "old" ? a.next : a.email,
        token: links[1],
        type: "email_change",
      });
      expect(await changeEvents(a.id)).toHaveLength(1);
      const evidence = await waitForNotificationCapture(events[0].id, a.id);
      captures.add(evidence.captureId);
      expect(evidence.delivery.smtp_recipient).toBe(a.next);
      const captured = await fetch(
        "http://127.0.0.1:55424/api/v1/message/" + evidence.captureId,
      ).then((r) => r.json());
      expect(captured.Text).not.toContain(a.email);
      expect(captured.Text).not.toContain(a.next);
      const data = await fetch(
        `${process.env.SUPABASE_URL}/rest/v1/profiles?id=eq.${a.id}&select=id`,
        {
          headers: {
            apikey: process.env.SUPABASE_ANON_KEY!,
            Authorization: `Bearer ${a.session.access_token}`,
          },
        },
      );
      expect(data.status).toBe(200);
      expect(await data.json()).toEqual([]);
    }, 45000);

  it("captures trusted Auth administrator changes without falsely attributing an actor", async () => {
    const a = await account();
    expect(
      (
        await authAdmin.auth.admin.updateUserById(a.id, {
          email: a.next,
          email_confirm: true,
        })
      ).error,
    ).toBeNull();
    expect(await snapshot(a.id)).toEqual({
      auth_email: a.next,
      profile_email: a.next,
    });
    expect(await activeSession(a.session.access_token, a.id)).toBeNull();
    expect(await changeEvents(a.id)).toHaveLength(1);
  });
  it("does not emit or revoke for metadata or unchanged identity writes", async () => {
    const a = await account();
    expect(
      (await a.client.auth.updateUser({ data: { test_label: "unchanged" } }))
        .error,
    ).toBeNull();
    await pool.query("update auth.users set email=email where id=$1", [a.id]);
    expect(await activeSession(a.session.access_token, a.id)).not.toBeNull();
    expect(await changeEvents(a.id)).toHaveLength(0);
  });
  it("rejects an unverified replacement without changing profile or sessions", async () => {
    const a = await account();
    await expect(
      pool.query(
        "update auth.users set email=$2,email_confirmed_at=null where id=$1",
        [a.id, a.next],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    expect(await snapshot(a.id)).toEqual({
      auth_email: a.email,
      profile_email: a.email,
    });
    expect(await activeSession(a.session.access_token, a.id)).not.toBeNull();
    expect(await changeEvents(a.id)).toHaveLength(0);
  });
  it("rolls back identity and session changes if the durable event cannot be recorded", async () => {
    const a = await account(),
      db = await pool.connect();
    try {
      await db.query("begin");
      await db.query("set local lock_timeout='2s'");
      await db.query(
        `alter table private.outbox add constraint qa_email_identity_failure check(resource_id is distinct from '${a.id}'::uuid) not valid`,
      );
      await expect(
        db.query("update auth.users set email=$2 where id=$1", [a.id, a.next]),
      ).rejects.toMatchObject({ code: "23514" });
    } finally {
      await db.query("rollback");
      db.release();
    }
    expect(await snapshot(a.id)).toEqual({
      auth_email: a.email,
      profile_email: a.email,
    });
    expect(await activeSession(a.session.access_token, a.id)).not.toBeNull();
    expect(await changeEvents(a.id)).toHaveLength(0);
    expect(
      (
        await pool.query(
          "select id from private.audit where resource_id=$1 and event='auth.email_changed'",
          [a.id],
        )
      ).rows,
    ).toHaveLength(0);
  });
  it("rejects an already-owned address without affecting either account", async () => {
    const a = await account(),
      b = await account();
    expect(
      (
        await authAdmin.auth.admin.updateUserById(a.id, {
          email: b.email,
          email_confirm: true,
        })
      ).error,
    ).toBeTruthy();
    expect(await snapshot(a.id)).toEqual({
      auth_email: a.email,
      profile_email: a.email,
    });
    expect(await snapshot(b.id)).toEqual({
      auth_email: b.email,
      profile_email: b.email,
    });
    expect(await activeSession(a.session.access_token, a.id)).not.toBeNull();
    expect(await changeEvents(a.id)).toHaveLength(0);
  });
  it("uses the new verified destination for previously queued ordinary account email", async () => {
    const a = await account();
    const event = await transaction(async (db) => {
      await emit(db, "auth.password_changed", "profile", a.id, null, [a.id]);
      const e = (
        await db.query(
          "select * from private.outbox where resource_id=$1 and event_type='auth.password_changed'",
          [a.id],
        )
      ).rows[0];
      await fanoutEventBatch(db, [e]);
      await db.query(
        "update private.deliveries set next_attempt_at=now()+interval '1 hour' where notification_id in(select id from public.notifications where event_id=$1)",
        [e.id],
      );
      return e;
    });
    expect(
      (
        await authAdmin.auth.admin.updateUserById(a.id, {
          email: a.next,
          email_confirm: true,
        })
      ).error,
    ).toBeNull();
    await pool.query(
      "update private.deliveries set next_attempt_at=now() where notification_id in(select id from public.notifications where event_id=$1)",
      [event.id],
    );
    const evidence = await waitForNotificationCapture(event.id, a.id);
    captures.add(evidence.captureId);
    expect(evidence.delivery.smtp_recipient).toBe(a.next);
  }, 30000);
  it("leaves profile anonymization to closure when Auth creates a soft-deletion tombstone", async () => {
    const a = await account();
    expect(
      (await authAdmin.auth.admin.deleteUser(a.id, true)).error,
    ).toBeNull();
    expect(
      (
        await pool.query("select email from public.profiles where id=$1", [
          a.id,
        ])
      ).rows,
    ).toEqual([{ email: a.email }]);
    expect(
      (
        await pool.query(
          "select deleted_at is not null deleted from auth.users where id=$1",
          [a.id],
        )
      ).rows,
    ).toEqual([{ deleted: true }]);
    expect(await changeEvents(a.id)).toHaveLength(0);
    expect(await activeSession(a.session.access_token, a.id)).toBeNull();
    expect(
      (
        await pool.query(
          "select id from private.audit where resource_id=$1 and event='auth.email_changed'",
          [a.id],
        )
      ).rows,
    ).toHaveLength(0);
  });

  it("completes the password-confirmed application flow without returning or retaining a new confirmation session", async () => {
    const a = await account();
    const call = async (path: string, body?: any) => {
      const r = await fetch("http://127.0.0.1:4100/api/v1/me/email" + path, {
        method: body ? "POST" : "GET",
        headers: {
          Authorization: `Bearer ${a.session.access_token}`,
          "Content-Type": "application/json",
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return {
        status: r.status,
        body: await r.json(),
        cookies: r.headers.get("set-cookie"),
      };
    };
    expect(
      (await call("/request", { email: a.next, password: "incorrect" })).status,
    ).toBe(403);
    expect((await call("")).body.pending_email).toBeNull();
    expect(
      (await call("/request", { email: a.next, password: a.password })).status,
    ).toBe(202);
    expect((await call("")).body).toEqual({
      current_email: a.email,
      pending_email: a.next,
    });
    const mails = await mailFor(a.tag),
      old = mails.find((m) => m.To.some((t: any) => t.Address === a.email)),
      next = mails.find((m) => m.To.some((t: any) => t.Address === a.next));
    expect(
      (
        await call("/verify", {
          code: confirmation(old),
          mailbox: "current",
          email: "foreign@example.test",
        })
      ).status,
    ).toBe(400);
    expect(
      (await call("/verify", { code: confirmation(old), mailbox: "current" }))
        .body,
    ).toMatchObject({ complete: false, sign_in_required: false });
    const done = await call("/verify", {
      code: confirmation(next),
      mailbox: "new",
    });
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ complete: true, sign_in_required: true });
    expect(JSON.stringify(done.body)).not.toMatch(/access_token|refresh_token/);
    expect(done.cookies).toContain("ps_access=;");
    expect(
      (
        await pool.query("select id from auth.sessions where user_id=$1", [
          a.id,
        ])
      ).rows,
    ).toHaveLength(0);
    expect(await snapshot(a.id)).toEqual({
      auth_email: a.next,
      profile_email: a.next,
    });
    expect((await call("")).status).toBe(401);
  });

  it("requires a signed-in active account and administrator MFA for email settings", async () => {
    const a = await account();
    const call = async (token?: string, path = "", body?: any) => {
      const r = await fetch("http://127.0.0.1:4100/api/v1/me/email" + path, {
        method: body ? "POST" : "GET",
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          "Content-Type": "application/json",
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: r.status, body: await r.json() };
    };
    expect((await call()).status).toBe(401);
    await pool.query(
      "update public.profiles set verification_status='suspended' where id=$1",
      [a.id],
    );
    expect((await call(a.session.access_token)).status).toBe(403);
    expect(
      (
        await call(a.session.access_token, "/request", {
          email: a.next,
          password: a.password,
        })
      ).status,
    ).toBe(403);
    await pool.query(
      "update public.profiles set verification_status='verified',is_admin=true where id=$1",
      [a.id],
    );
    expect((await call(a.session.access_token)).status).toBe(403);
    expect(
      (
        await call(a.session.access_token, "/request", {
          email: a.next,
          password: a.password,
        })
      ).status,
    ).toBe(403);
    const enrolled = await a.client.auth.mfa.enroll({
      factorType: "totp",
      friendlyName: "Email identity QA",
    });
    expect(enrolled.error).toBeNull();
    const verified = await a.client.auth.mfa.challengeAndVerify({
      factorId: enrolled.data!.id,
      code: totp(enrolled.data!.totp.secret),
    });
    expect(verified.error).toBeNull();
    const token = verified.data!.access_token;
    expect((await call(token)).status).toBe(200);
    expect(
      (await call(token, "/request", { email: a.next, password: a.password }))
        .status,
    ).toBe(202);
    expect(await activeSession(token, a.id)).toMatchObject({
      mfa_verified: true,
    });
    const mail = await mailFor(a.tag),
      old = mail.find((m) => m.To.some((t: any) => t.Address === a.email)),
      next = mail.find((m) => m.To.some((t: any) => t.Address === a.next));
    expect(
      (
        await call(token, "/verify", {
          mailbox: "new",
          code: confirmation(next),
        })
      ).body.complete,
    ).toBe(false);
    expect(
      (
        await call(token, "/verify", {
          mailbox: "current",
          code: confirmation(old),
        })
      ).body.complete,
    ).toBe(true);
    const login = await createAuthClient().auth.signInWithPassword({
      email: a.next,
      password: a.password,
    });
    expect(login.error).toBeNull();
    expect((await call(login.data.session!.access_token)).status).toBe(403);
    expect(
      (
        await pool.query("select status from auth.mfa_factors where id=$1", [
          enrolled.data!.id,
        ])
      ).rows,
    ).toEqual([{ status: "verified" }]);
  });

  it("does not let a different account or the wrong mailbox consume a confirmation code", async () => {
    const a = await account(),
      b = await account();
    const call = async (account: typeof a, path: string, body?: any) => {
      const r = await fetch("http://127.0.0.1:4100/api/v1/me/email" + path, {
        method: body ? "POST" : "GET",
        headers: {
          Authorization: `Bearer ${account.session.access_token}`,
          "Content-Type": "application/json",
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: r.status, body: await r.json() };
    };
    for (const p of [a, b])
      expect(
        (await call(p, "/request", { email: p.next, password: p.password }))
          .status,
      ).toBe(202);
    const mail = await mailFor(a.tag),
      old = mail.find((m) => m.To.some((t: any) => t.Address === a.email)),
      code = confirmation(old);
    expect(
      (await call(b, "/verify", { mailbox: "current", code })).status,
    ).toBe(400);
    expect((await call(a, "/verify", { mailbox: "new", code })).status).toBe(
      400,
    );
    expect(
      (await call(a, "/verify", { mailbox: "current", code })).body.complete,
    ).toBe(false);
    expect(
      (await call(a, "/verify", { mailbox: "current", code })).status,
    ).toBe(400);
    expect(await changeEvents(a.id)).toHaveLength(0);
    expect(await changeEvents(b.id)).toHaveLength(0);
    expect((await call(b, "")).body).toEqual({
      current_email: b.email,
      pending_email: b.next,
    });
  });

  it("retains password and verification attempt limits across route casing", async () => {
    const a = await account();
    const call = async (path: string, body: any) =>
      fetch("http://127.0.0.1:4100" + path, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${a.session.access_token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
    for (let i = 0; i < 5; i++)
      expect(
        (
          await call("/api/v1/me/email/request", {
            email: a.next,
            password: "wrong",
          })
        ).status,
      ).toBe(403);
    expect(
      (
        await call("/API/V1/ME/EMAIL/REQUEST/", {
          email: a.next,
          password: a.password,
        })
      ).status,
    ).toBe(429);
    const b = await account();
    const verify = async (path: string) =>
      fetch("http://127.0.0.1:4100" + path, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${b.session.access_token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ mailbox: "current", code: "000000" }),
      });
    for (let i = 0; i < 10; i++)
      expect((await verify("/api/v1/me/email/verify")).status).toBe(409);
    expect((await verify("/API/V1/ME/EMAIL/VERIFY/")).status).toBe(429);
    expect(await changeEvents(a.id)).toHaveLength(0);
    expect(await changeEvents(b.id)).toHaveLength(0);
  });

  it("rejects expired codes and completes with a fresh password-confirmed resend", async () => {
    const a = await account();
    const call = async (path: string, body: any) => {
      const r = await fetch("http://127.0.0.1:4100/api/v1/me/email" + path, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${a.session.access_token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      return { status: r.status, body: await r.json() };
    };
    expect(
      (await call("/request", { email: a.next, password: a.password })).status,
    ).toBe(202);
    const previous = await mailFor(a.tag),
      old = previous.find((m) => m.To.some((t: any) => t.Address === a.email));
    await pool.query(
      "update auth.users set email_change_sent_at=now()-interval '31 minutes' where id=$1",
      [a.id],
    );
    expect(
      (await call("/verify", { mailbox: "current", code: confirmation(old) }))
        .status,
    ).toBe(400);
    expect(await changeEvents(a.id)).toHaveLength(0);
    expect(
      (await call("/request", { email: a.next, password: a.password })).status,
    ).toBe(202);
    const refreshed = (await mailFor(a.tag)).filter(
      (m) => !previous.some((p) => p.ID === m.ID),
    );
    expect(refreshed).toHaveLength(2);
    const latestOld = refreshed.find((m) =>
        m.To.some((t: any) => t.Address === a.email),
      ),
      latestNew = refreshed.find((m) =>
        m.To.some((t: any) => t.Address === a.next),
      );
    expect(
      (
        await call("/verify", {
          mailbox: "current",
          code: confirmation(latestOld),
        })
      ).body.complete,
    ).toBe(false);
    expect(
      (await call("/verify", { mailbox: "new", code: confirmation(latestNew) }))
        .body.complete,
    ).toBe(true);
    expect(await changeEvents(a.id)).toHaveLength(1);
  });

  for (const first of ["current", "new"] as const)
    it(`replaces a pending address after ${first} confirmation and requires both fresh codes`, async () => {
      const a = await account(),
        replacement = `identity-replacement-${a.tag}@example.test`;
      expect(
        (
          await emailCall(a, "/request", {
            email: a.next,
            password: a.password,
          })
        ).status,
      ).toBe(202);
      const original = await mailFor(a.tag);
      const code = (mails: any[], address: string) =>
        confirmation(
          mails.find((m) => m.To.some((t: any) => t.Address === address)),
        );
      expect(
        (
          await emailCall(a, "/verify", {
            mailbox: first,
            code: code(original, first === "current" ? a.email : a.next),
          })
        ).body.complete,
      ).toBe(false);
      // Advance only this synthetic account's provider resend timestamp; the
      // codes are still within their 30-minute lifetime when superseded.
      await pool.query(
        "update auth.users set email_change_sent_at=now()-interval '2 minutes' where id=$1",
        [a.id],
      );
      expect(
        (
          await emailCall(a, "/request", {
            email: replacement,
            password: a.password,
          })
        ).status,
      ).toBe(202);
      expect((await emailCall(a, "")).body.pending_email).toBe(replacement);
      const fresh = (await mailFor(a.tag)).filter(
        (m) => !original.some((p) => p.ID === m.ID),
      );
      expect(fresh).toHaveLength(2);
      const stale = await createAuthClient().auth.verifyOtp({
        email: first === "current" ? a.next : a.email,
        token: code(original, first === "current" ? a.next : a.email),
        type: "email_change",
      });
      expect(stale.error).toBeTruthy();
      expect(await changeEvents(a.id)).toHaveLength(0);
      expect(
        (
          await emailCall(a, "/verify", {
            mailbox: "new",
            code: code(fresh, replacement),
          })
        ).body.complete,
      ).toBe(false);
      expect(await snapshot(a.id)).toEqual({
        auth_email: a.email,
        profile_email: a.email,
      });
      expect(
        (
          await emailCall(a, "/verify", {
            mailbox: "current",
            code: code(fresh, a.email),
          })
        ).body.complete,
      ).toBe(true);
      expect(await snapshot(a.id)).toEqual({
        auth_email: replacement,
        profile_email: replacement,
      });
      expect(await changeEvents(a.id)).toHaveLength(1);
    });

  it("handles simultaneous confirmations without stranded pending state or duplicate identity events", async () => {
    const a = await account();
    expect(
      (await emailCall(a, "/request", { email: a.next, password: a.password }))
        .status,
    ).toBe(202);
    const mails = await mailFor(a.tag);
    const inputs = (["current", "new"] as const).map((mailbox) => ({
      mailbox,
      code: confirmation(
        mails.find((m) =>
          m.To.some(
            (t: any) =>
              t.Address === (mailbox === "current" ? a.email : a.next),
          ),
        ),
      ),
    }));
    const results = await Promise.all(
      inputs.map((body) => emailCall(a, "/verify", body)),
    );
    expect(results.filter((r) => r.status === 200).length).toBeGreaterThan(0);
    for (let i = 0; i < results.length; i++) {
      expect([200, 409]).toContain(results[i].status);
      if (results[i].status === 409)
        results[i] = await emailCall(a, "/verify", inputs[i]);
    }
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(results.some((r) => r.body.complete)).toBe(true);
    expect(await snapshot(a.id)).toEqual({
      auth_email: a.next,
      profile_email: a.next,
    });
    expect(await changeEvents(a.id)).toHaveLength(1);
    expect(
      (
        await pool.query("select id from auth.sessions where user_id=$1", [
          a.id,
        ])
      ).rows,
    ).toHaveLength(0);
  });

  it("does not consume both confirmations when one mailbox code is submitted concurrently twice", async () => {
    const a = await account();
    expect(
      (await emailCall(a, "/request", { email: a.next, password: a.password }))
        .status,
    ).toBe(202);
    const mails = await mailFor(a.tag),
      current = confirmation(
        mails.find((m) => m.To.some((t: any) => t.Address === a.email)),
      );
    const results = await Promise.all(
      [1, 2].map(() =>
        emailCall(a, "/verify", { mailbox: "current", code: current }),
      ),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect([400, 409]).toContain(results.find((r) => r.status !== 200)?.status);
    expect(await snapshot(a.id)).toEqual({
      auth_email: a.email,
      profile_email: a.email,
    });
    expect(await changeEvents(a.id)).toHaveLength(0);
    expect(
      (
        await emailCall(a, "/verify", {
          mailbox: "new",
          code: confirmation(
            mails.find((m) => m.To.some((t: any) => t.Address === a.next)),
          ),
        })
      ).body.complete,
    ).toBe(true);
    expect(await changeEvents(a.id)).toHaveLength(1);
  });

  it("uses a database-backed account lock and releases it without blocking another account", async () => {
    const a = await account(),
      b = await account(),
      lock = await pool.connect();
    try {
      await lock.query("begin");
      await lock.query(
        "select pg_advisory_xact_lock(hashtextextended('email-identity:'||$1,0))",
        [a.id],
      );
      const denied = await emailCall(a, "/request", {
        email: a.next,
        password: a.password,
      });
      expect(denied.status).toBe(409);
      expect(denied.body.error).toContain("in progress");
      expect(
        (await emailCall(a, "/verify", { mailbox: "current", code: "000000" }))
          .status,
      ).toBe(409);
      expect((await emailCall(a, "")).body.pending_email).toBeNull();
      expect(await mailFor(a.tag)).toHaveLength(0);
      expect(
        (
          await emailCall(b, "/request", {
            email: b.next,
            password: b.password,
          })
        ).status,
      ).toBe(202);
    } finally {
      await lock.query("rollback");
      lock.release();
    }
    expect(
      (await emailCall(a, "/request", { email: a.next, password: a.password }))
        .status,
    ).toBe(202);
    expect((await emailCall(a, "")).body.pending_email).toBe(a.next);
  });

  it("does not grant runtime or browser roles the ability to update Auth identity or execute the trigger directly", async () => {
    for (const role of ["pitchside_api", "anon", "authenticated"]) {
      const result = (
        await pool.query(
          "select has_table_privilege($1,'auth.users','UPDATE') auth_update,has_function_privilege($1,'private.handle_pitchside_email_change()','EXECUTE') trigger_execute",
          [role],
        )
      ).rows[0];
      expect(result).toEqual({ auth_update: false, trigger_execute: false });
    }
  });
});
