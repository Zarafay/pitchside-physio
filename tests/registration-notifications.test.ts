import { localDemoPassword } from "../scripts/lib/local-demo.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { beforeAll, afterAll, describe, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import nodemailer from "nodemailer";
import fs from "node:fs";
import pg from "pg";
import { parse } from "dotenv";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { authAdmin, createAuthClient } from "../apps/api/src/auth.ts";
import {
  registrationContext,
  registrationEvent,
} from "../apps/api/src/registration-notifications.ts";
import {
  processEvents,
  claimNextEmail,
  deliverClaimedEmail,
} from "../apps/api/src/events.ts";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
import { totp } from "./helpers/totp.ts";
const users: string[] = [],
  captures = new Set<string>();
const tag = randomUUID(),
  password = localDemoPassword();
let reviewer: any, passwordToken: string, adminToken: string;
async function create(profession = "Physiotherapist", confirmed = false) {
  const email = `registered-${randomUUID()}@example.test`;
  const result = await authAdmin.auth.admin.createUser({
    email,
    password,
    email_confirm: confirmed,
    user_metadata: {
      pitchside_onboarding: "v1",
      full_name: `Registration QA ${tag}`,
      county: "Cork",
      profession,
      is_admin: true,
      verification_status: "verified",
    },
  });
  expect(result.error).toBeNull();
  const id = result.data.user!.id;
  users.push(id);
  return { id, email };
}
async function confirm(id: string) {
  expect(
    (await authAdmin.auth.admin.updateUserById(id, { email_confirm: true }))
      .error,
  ).toBeNull();
}
async function events(id: string) {
  return rows(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type=$2",
    [id, registrationEvent],
  );
}
async function fanout(e: any, uid = reviewer.id) {
  for (let i = 0; i < 40; i++) {
    await processEvents();
    const d = await one(
      pool,
      "select d.*,n.href,n.body,n.title from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=$1 and n.user_id=$2 and d.channel='email'",
      [e.id, uid],
    );
    if (d) return d;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw Error("Registration fanout missing");
}
async function call(query: string, token = adminToken) {
  const r = await fetch(
    `http://127.0.0.1:4100/api/v1/admin/directory?${query}`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  return { status: r.status, data: await r.json() };
}
// Leave room for this functional file regardless of Vitest file ordering.
// Runtime security tests retain their real limits and counters.
beforeAll(() => waitForSharedIPBudget({ api: 150, auth: 15, mfa: 10 }), 65000);
beforeAll(async () => {
  // No onboarding metadata: this fixture administrator is not a new practitioner.
  const email = `registration-admin-${tag}@example.test`;
  const r = await authAdmin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
  });
  expect(r.error).toBeNull();
  reviewer = { id: r.data.user!.id, email };
  users.push(reviewer.id);
  await pool.query(
    "insert into public.profiles(id,email,full_name,profession,is_admin) values($1,$2,'Registration QA administrator','Club organiser',true)",
    [reviewer.id, email],
  );
  const client = createAuthClient();
  const login = await client.auth.signInWithPassword({ email, password });
  expect(login.error).toBeNull();
  passwordToken = login.data.session!.access_token;
  const factor = await client.auth.mfa.enroll({
    factorType: "totp",
    friendlyName: "Registration QA",
  });
  expect(factor.error).toBeNull();
  const v = await client.auth.mfa.challengeAndVerify({
    factorId: factor.data!.id,
    code: totp(factor.data!.totp.secret),
  });
  expect(v.error).toBeNull();
  adminToken = v.data!.access_token;
}, 30000);
afterAll(async () => {
  await pool.query(
    "update public.profiles set is_admin=false,verification_status='suspended' where id=any($1::uuid[])",
    [users],
  );
  const ds = await rows(
    pool,
    "select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id join private.outbox e on e.id=n.event_id where e.resource_id=any($1::uuid[]) or e.actor_id=any($1::uuid[]) or d.user_id=any($1::uuid[])",
    [users],
  );
  for (const d of ds) {
    const c = await findLocalCapture(d);
    if (c.outcome === "matched") captures.add(c.capture_id);
  }
  await transaction(async (db) => {
    const es = (
      await rows(
        db,
        "select id from private.outbox where resource_id=any($1::uuid[]) or actor_id=any($1::uuid[]) for update",
        [users],
      )
    ).map((e) => e.id);
    await db.query(
      "select id from public.profiles where id=any($1::uuid[]) order by id for update",
      [users],
    );
    await db.query(
      "delete from private.deliveries where user_id=any($1::uuid[]) or notification_id in(select id from public.notifications where event_id=any($2::uuid[]))",
      [users, es],
    );
    await db.query(
      "delete from public.notifications where user_id=any($1::uuid[]) or event_id=any($2::uuid[])",
      [users, es],
    );
    await db.query("delete from private.outbox where id=any($1::uuid[])", [es]);
    await db.query(
      "delete from private.audit where actor_id=any($1::uuid[]) or resource_id=any($1::uuid[])",
      [users],
    );
    await db.query("delete from public.profiles where id=any($1::uuid[])", [
      users,
    ]);
  });
  for (const id of users)
    expect((await authAdmin.auth.admin.deleteUser(id)).error).toBeNull();
  if (captures.size)
    await fetch("http://127.0.0.1:55424/api/v1/messages", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ IDs: [...captures] }),
    });
  await pool.end();
}, 30000);
describe("Verified practitioner registration alerts", () => {
  it("waits for verification and emits one minimal admin event across repeated confirmation", async () => {
    const p = await create();
    expect(await events(p.id)).toEqual([]);
    expect(
      await one(
        pool,
        "select * from private.practitioner_registrations where user_id=$1",
        [p.id],
      ),
    ).toBeUndefined();
    await confirm(p.id);
    const [e] = await events(p.id);
    expect(e.recipient_ids).toContain(reviewer.id);
    expect(e.recipient_ids).not.toContain(p.id);
    expect(e.metadata).toEqual({});
    expect(
      await one(
        pool,
        "select is_admin,verification_status from public.profiles where id=$1",
        [p.id],
      ),
    ).toEqual({ is_admin: false, verification_status: "pending" });
    await pool.query(
      "update auth.users set email_confirmed_at=null where id=$1",
      [p.id],
    );
    await confirm(p.id);
    await confirm(p.id);
    expect(await events(p.id)).toHaveLength(1);
    expect(
      await rows(
        pool,
        "select id from private.audit where resource_id=$1 and event=$2",
        [p.id, registrationEvent],
      ),
    ).toHaveLength(1);
  });
  it("excludes organisers and includes preconfirmed practitioner provisioning without duplicate alerts", async () => {
    const organiser = await create("Club organiser", true),
      practitioner = await create("Student", true);
    expect(await events(organiser.id)).toHaveLength(0);
    expect(await events(practitioner.id)).toHaveLength(1);
    await confirm(practitioner.id);
    expect(await events(practitioner.id)).toHaveLength(1);
  });
  it("serializes concurrent confirmations to one receipt, outbox event and audit record", async () => {
    const p = await create();
    await Promise.all([
      pool.query("update auth.users set email_confirmed_at=now() where id=$1", [
        p.id,
      ]),
      pool.query("update auth.users set email_confirmed_at=now() where id=$1", [
        p.id,
      ]),
    ]);
    expect(await events(p.id)).toHaveLength(1);
    expect(
      await rows(
        pool,
        "select * from private.practitioner_registrations where user_id=$1",
        [p.id],
      ),
    ).toHaveLength(1);
    expect(
      await rows(
        pool,
        "select id from private.audit where resource_id=$1 and event=$2",
        [p.id, registrationEvent],
      ),
    ).toHaveLength(1);
  });
  it("rolls back registration receipts and alerts with the verification transaction", async () => {
    const p = await create(),
      db = await pool.connect();
    try {
      await db.query("begin");
      await db.query(
        "update auth.users set email_confirmed_at=now() where id=$1",
        [p.id],
      );
      expect(
        await rows(
          db,
          "select id from private.outbox where resource_id=$1 and event_type=$2",
          [p.id, registrationEvent],
        ),
      ).toHaveLength(1);
      await db.query("rollback");
    } finally {
      db.release();
    }
    expect(await events(p.id)).toHaveLength(0);
    expect(
      await one(
        pool,
        "select * from private.practitioner_registrations where user_id=$1",
        [p.id],
      ),
    ).toBeUndefined();
    expect(
      (await one(
        pool,
        "select email_confirmed_at from auth.users where id=$1",
        [p.id],
      ))!.email_confirmed_at,
    ).toBeNull();
  });
  it("revalidates subject proof, current administrator status, suspension and captured audience", async () => {
    const p = await create("Physiotherapist", true),
      [e] = await events(p.id);
    expect((await registrationContext(pool, e, reviewer.id))?.href).toBe(
      `/admin?tab=directory&account=${p.id}`,
    );
    expect(await registrationContext(pool, e, p.id)).toBeNull();
    expect(
      await registrationContext(pool, { ...e, recipient_ids: [] }, reviewer.id),
    ).toBeNull();
    for (const change of [
      "is_admin=false",
      "verification_status='suspended'",
    ]) {
      await pool.query(`update public.profiles set ${change} where id=$1`, [
        reviewer.id,
      ]);
      expect(await registrationContext(pool, e, reviewer.id)).toBeNull();
      await pool.query(
        "update public.profiles set is_admin=true,verification_status='pending' where id=$1",
        [reviewer.id],
      );
    }
    await pool.query(
      "update auth.users set email_confirmed_at=null where id=$1",
      [p.id],
    );
    expect(await registrationContext(pool, e, reviewer.id)).toBeNull();
    await confirm(p.id);
    await pool.query(
      "update public.profiles set verification_status='suspended' where id=$1",
      [p.id],
    );
    expect(await registrationContext(pool, e, reviewer.id)).toBeNull();
  });
  it("blocks untrusted users from the receipt and narrow Auth projection", async () => {
    const db = await pool.connect();
    try {
      await db.query("begin");
      await db.query("set local role authenticated");
      await expect(
        db.query("select private.registration_notice_allowed($1,$2)", [
          reviewer.id,
          reviewer.id,
        ]),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await db.query("rollback");
      db.release();
    }
    const runtime = new pg.Pool({
      connectionString: parse(fs.readFileSync(".env.local")).DATABASE_URL,
    });
    try {
      expect(
        (await one(
          runtime,
          "select private.registration_notice_allowed($1,$2) allowed",
          [reviewer.id, reviewer.id],
        ))!.allowed,
      ).toBe(false);
      await expect(
        runtime.query("select * from private.practitioner_registrations"),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await runtime.end();
    }
  });
  it("creates one admin inbox/email delivery and captures real local SMTP with a private account link", async () => {
    const p = await create("Physiotherapist", true),
      [e] = await events(p.id),
      d = await fanout(e);
    expect(d.href).toBe(`/admin?tab=directory&account=${p.id}`);
    expect(d.body).not.toContain(p.email);
    expect(d.body).not.toContain(tag);
    expect(d.body).toContain("does not establish clinical eligibility");
    const transport = nodemailer.createTransport({
      host: "127.0.0.1",
      port: 55425,
      secure: false,
      ignoreTLS: true,
    });
    let current = await one(
      pool,
      "select * from private.deliveries where id=$1",
      [d.id],
    );
    if (current!.status === "queued") {
      const claimed = await claimNextEmail(d.id);
      if (claimed)
        await deliverClaimedEmail(claimed, (mail) => transport.sendMail(mail));
    }
    for (let i = 0; i < 60; i++) {
      current = await one(
        pool,
        "select * from private.deliveries where id=$1",
        [d.id],
      );
      if (current!.status === "accepted") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(current!.status).toBe("accepted");
    const captured = await findLocalCapture(current!);
    expect(captured.outcome).toBe("matched");
    if (captured.outcome === "matched") captures.add(captured.capture_id);
    await processEvents();
    expect(
      await rows(
        pool,
        "select id from public.notifications where event_id=$1 and user_id=$2",
        [e.id, reviewer.id],
      ),
    ).toHaveLength(1);
    expect(
      await rows(
        pool,
        "select id from public.notifications where event_id=$1 and user_id=$2",
        [e.id, p.id],
      ),
    ).toHaveLength(0);
  });
  it("suppresses claimed mail after administrator revocation before SMTP", async () => {
    const p = await create("Physiotherapist", true),
      [e] = await events(p.id),
      d = await fanout(e),
      token = randomUUID();
    const claimed = await one(
      pool,
      "update private.deliveries set status='sending',claimed_at=now(),claim_token=$2,lease_expires_at=now()+interval '60 seconds',smtp_started_at=null,attempts=attempts+1 where id=$1 returning id,claim_token,attempts",
      [d.id, token],
    );
    await pool.query("update public.profiles set is_admin=false where id=$1", [
      reviewer.id,
    ]);
    const send = vi.fn();
    try {
      await deliverClaimedEmail(claimed as any, send);
      expect(send).not.toHaveBeenCalled();
      expect(
        (await one(pool, "select status from private.deliveries where id=$1", [
          d.id,
        ]))!.status,
      ).toBe("suppressed");
    } finally {
      await pool.query("update public.profiles set is_admin=true where id=$1", [
        reviewer.id,
      ]);
    }
  });
  it("filters the exact account before pagination and enforces MFA and validated identifiers", async () => {
    const p = await create("Physiotherapist", true);
    const result = await call(`account=${p.id}`);
    expect(result.status).toBe(200);
    expect(result.data.total).toBe(1);
    expect(result.data.items.map((x: any) => x.id)).toEqual([p.id]);
    expect((await call(`account=${p.id}&kind=organisation`)).data.total).toBe(
      0,
    );
    expect((await call(`account=${randomUUID()}`)).data.total).toBe(0);
    expect((await call("account=invalid")).status).toBe(400);
    expect((await call(`account=${p.id}`, passwordToken)).status).toBe(403);
    expect((await call(`account=${p.id}`, "")).status).toBe(401);
  });
});
