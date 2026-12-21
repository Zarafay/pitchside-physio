import { localDemoPassword, localDemoAdminEmail } from "../scripts/lib/local-demo.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { beforeAll, afterAll, describe, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one, rows, transaction, type DB } from "../apps/api/src/db.ts";
import { authAdmin, createAuthClient } from "../apps/api/src/auth.ts";
import {
  credentialPhase,
  credentialProjection,
  scheduleCredentials,
  scheduledCredentialContext,
} from "../apps/api/src/credential-notifications.ts";
import {
  processEvents,
  deliverEmails,
  deliverClaimedEmail,
} from "../apps/api/src/events.ts";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
import { totp } from "./helpers/totp.ts";
const people: Record<string, any> = {},
  users: string[] = [],
  credentials: string[] = [];
const tag = randomUUID();
async function call(path: string, who = "admin", method = "GET", body?: any) {
  const r = await fetch("http://127.0.0.1:4100/api/v1" + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${people[who]?.token || ""}`,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: r.status, data: await r.json() };
}
async function fixture(
  db: DB,
  days: number | null = 20,
  kind = "insurance",
  user = people.owner.id,
) {
  const c = (await one(
    db,
    "insert into public.credentials(user_id,kind,label,status,expires_at) values($1,$2,$3,'approved',case when $4::int is null then null else (now() at time zone 'Europe/Dublin')::date+$4 end) returning *",
    [user, kind, `Expiry QA ${tag}`, days],
  ))!;
  credentials.push(c.id);
  return c;
}
async function rollback(fn: (db: DB) => Promise<void>) {
  const db = await pool.connect();
  try {
    await db.query("begin");
    await fn(db);
  } finally {
    await db.query("rollback");
    db.release();
  }
}
async function event(db: DB, id: string) {
  return (await one(
    db,
    "select * from private.outbox where resource_id=$1 and event_type in ('credential.expiry_reminder','credential.expired') order by created_at desc,id desc limit 1",
    [id],
  ))!;
}
async function note(e: string, user: string) {
  for (let i = 0; i < 40; i++) {
    await processEvents();
    const d = await one(
      pool,
      "select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=$1 and n.user_id=$2 and d.channel='email'",
      [e, user],
    );
    if (d) return d;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw Error("Expected reminder fanout");
}
async function claim(d: any) {
  const token = randomUUID();
  return (await one(
    pool,
    "update private.deliveries set status='sending',claimed_at=now(),claim_token=$2,lease_expires_at=now()+interval '60 seconds',smtp_started_at=null,attempts=attempts+1 where id=$1 returning id,claim_token,attempts",
    [d.id, token],
  ))!;
}
// Leave room for this functional file regardless of Vitest file ordering.
// Runtime security tests retain their real limits and counters.
beforeAll(() => waitForSharedIPBudget({ api: 150, auth: 15, mfa: 10 }), 65000);
beforeAll(async () => {
  for (const role of ["owner", "admin", "other"]) {
    const email = `expiry-${role}-${tag}@example.test`;
    const a = await authAdmin.auth.admin.createUser({
      email,
      password: localDemoPassword(),
      email_confirm: true,
    });
    expect(a.error).toBeNull();
    const id = a.data.user!.id;
    users.push(id);
    await pool.query(
      "insert into public.profiles(id,email,full_name,profession,is_practitioner,is_admin) values($1,$2,$3,'Physiotherapist',$4,$5)",
      [
        id,
        email,
        `Expiry QA ${role} ${tag}`,
        role === "owner",
        role === "admin",
      ],
    );
    const client = createAuthClient();
    const login = await client.auth.signInWithPassword({
      email,
      password: localDemoPassword(),
    });
    expect(login.error).toBeNull();
    people[role] = {
      id,
      email,
      token: login.data.session!.access_token,
      client,
    };
  }
  people.passwordAdmin = { ...people.admin };
  const c = people.admin.client;
  const f = await c.auth.mfa.enroll({
    factorType: "totp",
    friendlyName: "Temporary expiry QA",
  });
  expect(f.error).toBeNull();
  const v = await c.auth.mfa.challengeAndVerify({
    factorId: f.data!.id,
    code: totp(f.data!.totp.secret),
  });
  expect(v.error).toBeNull();
  people.admin.token = v.data!.access_token;
}, 30000);
afterAll(async () => {
  await pool.query(
    "update public.profiles set is_admin=false,verification_status='suspended' where id=any($1::uuid[])",
    [users],
  );
  const captures: string[] = [];
  const ds = await rows(
    pool,
    "select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id join private.outbox e on e.id=n.event_id where e.resource_id=any($1::uuid[]) or e.actor_id=any($2::uuid[]) or d.user_id=any($2::uuid[])",
    [credentials, users],
  );
  for (const d of ds) {
    const f = await findLocalCapture(d);
    if (f.outcome === "matched") captures.push(f.capture_id);
  }
  await transaction(async (db) => {
    const es = (
      await rows(
        db,
        "select id from private.outbox where resource_id=any($1::uuid[]) or actor_id=any($2::uuid[]) for update",
        [[...credentials, ...users], users],
      )
    ).map((e) => e.id);
    await db.query(
      "select id from public.profiles where id=any($1::uuid[]) order by id for update",
      [users],
    );
    await db.query(
      "delete from private.deliveries where notification_id in(select id from public.notifications where event_id=any($1::uuid[])) or user_id=any($2::uuid[])",
      [es, users],
    );
    await db.query(
      "delete from public.notifications where event_id=any($1::uuid[]) or user_id=any($2::uuid[])",
      [es, users],
    );
    await db.query("delete from private.outbox where id=any($1::uuid[])", [es]);
    await db.query(
      "delete from private.audit where resource_id=any($1::uuid[]) or actor_id=any($2::uuid[])",
      [[...credentials, ...users], users],
    );
    await db.query(
      "delete from private.schedule_receipts where key like any($1::text[])",
      [credentials.map((id) => `%:${id}:%`)],
    );
    await db.query("delete from public.credentials where id=any($1::uuid[])", [
      credentials,
    ]);
    await db.query("delete from public.profiles where id=any($1::uuid[])", [
      users,
    ]);
  });
  for (const id of users)
    expect((await authAdmin.auth.admin.deleteUser(id)).error).toBeNull();
  if (captures.length)
    await fetch("http://127.0.0.1:55424/api/v1/messages", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ IDs: captures }),
    });
  await pool.end();
}, 30000);
describe("Credential renewal notifications and review queue", () => {
  it("chooses only the current reminder window, including the final valid Irish calendar day", () => {
    const base = {
      expires_at: "2030-01-01",
      status: "approved",
      scan_cleared: true,
      has_replacement: false,
    };
    for (const [days, want] of [
      [31, null],
      [30, 30],
      [8, 30],
      [7, 7],
      [2, 7],
      [1, 1],
      [0, 1],
    ] as const)
      expect(
        credentialPhase({ ...base, days_remaining: days })?.days ?? null,
      ).toBe(want);
    expect(credentialPhase({ ...base, days_remaining: -1 })?.type).toBe(
      "credential.expired",
    );
    for (const patch of [
      { has_replacement: true },
      { scan_cleared: false },
      { status: "pending" },
      { expires_at: null },
    ])
      expect(
        credentialPhase({ ...base, days_remaining: 1, ...patch }),
      ).toBeNull();
  });
  it("emits one useful reminder to owner and administrators and rejects an obsolete phase or date", async () =>
    rollback(async (db) => {
      const c = await fixture(db, 5);
      await scheduleCredentials(db, c.id);
      await scheduleCredentials(db, c.id);
      const e = await event(db, c.id);
      expect(e.metadata).toEqual({
        expires_on: c.expires_at,
        reminder_days: 7,
      });
      expect(e.recipient_ids).toEqual(
        expect.arrayContaining([people.owner.id, people.admin.id]),
      );
      expect(
        await rows(db, "select id from private.outbox where resource_id=$1", [
          c.id,
        ]),
      ).toHaveLength(1);
      expect(
        (await scheduledCredentialContext(db, e, people.owner.id))?.body,
      ).toContain(c.expires_at);
      expect(
        (await scheduledCredentialContext(db, e, people.admin.id))?.href,
      ).toBe("/verification?filter=expiring");
      expect(
        await scheduledCredentialContext(db, e, people.other.id),
      ).toBeNull();
      expect(
        await scheduledCredentialContext(
          db,
          { ...e, metadata: { ...e.metadata, reminder_days: 30 } },
          people.owner.id,
        ),
      ).toBeNull();
      await db.query(
        "update public.credentials set expires_at=expires_at+1 where id=$1",
        [c.id],
      );
      expect(
        await scheduledCredentialContext(db, e, people.owner.id),
      ).toBeNull();
    }));
  it("preserves legacy 30-day receipts while allowing a later current phase", async () =>
    rollback(async (db) => {
      const c = await fixture(db, 20);
      await db.query("insert into private.schedule_receipts(key) values($1)", [
        `credential.expiry_reminder:${c.id}:${c.expires_at}`,
      ]);
      await scheduleCredentials(db, c.id);
      expect(await event(db, c.id)).toBeUndefined();
      await db.query(
        "update public.credentials set expires_at=expires_at-15 where id=$1",
        [c.id],
      );
      await scheduleCredentials(db, c.id);
      expect((await event(db, c.id)).metadata.reminder_days).toBe(7);
    }));
  it("requires an approved scan-cleared replacement before suppressing renewal warnings", async () =>
    rollback(async (db) => {
      const c = await fixture(db, 3);
      await scheduleCredentials(db, c.id);
      const e = await event(db, c.id);
      const newer = await fixture(db, 90);
      await db.query(
        "update public.credentials set status='pending' where id=$1",
        [newer.id],
      );
      expect(
        await scheduledCredentialContext(db, e, people.owner.id),
      ).not.toBeNull();
      await db.query(
        "update public.credentials set status='approved',storage_path='synthetic-unscanned' where id=$1",
        [newer.id],
      );
      expect(
        await scheduledCredentialContext(db, e, people.owner.id),
      ).not.toBeNull();
      await db.query(
        "update public.credentials set storage_path=null where id=$1",
        [newer.id],
      );
      expect(
        await scheduledCredentialContext(db, e, people.owner.id),
      ).toBeNull();
    }));
  it("expires old records without restricting a practitioner protected by approved replacement evidence", async () =>
    rollback(async (db) => {
      await fixture(db, 90, "qualification");
      const c = await fixture(db, -1);
      await fixture(db, 120);
      await scheduleCredentials(db, c.id);
      expect(
        (await one(db, "select status from public.credentials where id=$1", [
          c.id,
        ]))!.status,
      ).toBe("expired");
      expect(
        (await one(
          db,
          "select verification_status from public.profiles where id=$1",
          [people.owner.id],
        ))!.verification_status,
      ).toBe("verified");
      expect(await event(db, c.id)).toBeUndefined();
    }));
  it("restricts missing evidence and emits expiration once, while treating today as still valid", async () =>
    rollback(async (db) => {
      await fixture(db, 90, "qualification");
      const c = await fixture(db, 0);
      await scheduleCredentials(db, c.id);
      expect(
        (await one(db, "select status from public.credentials where id=$1", [
          c.id,
        ]))!.status,
      ).toBe("approved");
      await db.query(
        "update public.credentials set expires_at=expires_at-1 where id=$1",
        [c.id],
      );
      await scheduleCredentials(db, c.id);
      await scheduleCredentials(db, c.id);
      // now() is transaction-stable: the reminder and expiry share a timestamp.
      // Select the semantic event, never infer chronology from random UUIDs.
      const e = (await one(
        db,
        "select * from private.outbox where resource_id=$1 and event_type='credential.expired'",
        [c.id],
      ))!;
      expect(e.event_type).toBe("credential.expired");
      expect(
        (await one(
          db,
          "select verification_status from public.profiles where id=$1",
          [people.owner.id],
        ))!.verification_status,
      ).toBe("needs_information");
      expect(
        (await scheduledCredentialContext(db, e, people.owner.id))?.body,
      ).toContain("has expired");
      expect(
        await rows(
          db,
          "select id from private.outbox where resource_id=$1 and event_type='credential.expired'",
          [c.id],
        ),
      ).toHaveLength(1);
    }));
  it("does not starve new reminders behind 100 already-receipted records", async () =>
    rollback(async (db) => {
      const ids = Array.from({ length: 100 }, () => randomUUID());
      await db.query(
        "insert into auth.users(id,email) select id,id::text||'@example.test' from unnest($1::uuid[]) as x(id)",
        [ids],
      );
      await db.query(
        "insert into public.profiles(id,email,full_name,profession) select id,id::text||'@example.test','Synthetic batch','Physiotherapist' from unnest($1::uuid[]) as x(id)",
        [ids],
      );
      const cs = await rows(
        db,
        "insert into public.credentials(user_id,kind,label,status,expires_at) select id,'insurance','Synthetic receipted batch','approved',(now() at time zone 'Europe/Dublin')::date+2 from unnest($1::uuid[]) as x(id) returning id,expires_at",
        [ids],
      );
      for (const c of cs)
        await db.query(
          "insert into private.schedule_receipts(key) values($1)",
          [`credential.expiry_reminder:${c.id}:${c.expires_at}:7d`],
        );
      const later = await fixture(db, 20);
      await scheduleCredentials(db);
      expect((await event(db, later.id)).metadata.reminder_days).toBe(30);
    }));
  it("captures real local renewal emails for the owner and admin with private action destinations", async () => {
    const c = await fixture(pool, 20, "registration");
    await Promise.all([
      transaction((db) => scheduleCredentials(db, c.id)),
      transaction((db) => scheduleCredentials(db, c.id)),
    ]);
    const e = await event(pool, c.id);
    expect(
      await rows(pool, "select id from private.outbox where resource_id=$1", [
        c.id,
      ]),
    ).toHaveLength(1);
    for (const role of ["owner", "admin"]) {
      let d = await note(e.id, people[role].id);
      for (let i = 0; i < 40 && d.status !== "accepted"; i++) {
        await deliverEmails();
        await new Promise((r) => setTimeout(r, 50));
        d = await one(pool, "select * from private.deliveries where id=$1", [
          d.id,
        ]);
      }
      expect(d.status).toBe("accepted");
      expect((await findLocalCapture(d)).outcome).toBe("matched");
      const n = (await one(
        pool,
        "select body,href from public.notifications where id=$1",
        [d.notification_id],
      ))!;
      expect(n.body).toContain(c.expires_at);
      expect(n.body).not.toContain("storage_path");
      expect(n.href).toBe(
        role === "owner" ? "/profile?section=credentials" : "/verification?filter=expiring",
      );
    }
  });
  it("suppresses claimed email after approval is withdrawn or admin access is revoked", async () => {
    const c = await fixture(pool, 5, "first_aid");
    await transaction((db) => scheduleCredentials(db, c.id));
    const e = await event(pool, c.id),
      d = await note(e.id, people.owner.id),
      a = await note(e.id, people.admin.id);
    const send = vi.fn(async () => ({ messageId: "should-not-send" }));
    const owned = await claim(d);
    await pool.query(
      "update public.credentials set status='rejected' where id=$1",
      [c.id],
    );
    await deliverClaimedEmail(owned, send);
    expect(send).not.toHaveBeenCalled();
    expect(
      (await one(pool, "select status from private.deliveries where id=$1", [
        d.id,
      ]))!.status,
    ).toBe("suppressed");
    await pool.query(
      "update public.credentials set status='approved' where id=$1",
      [c.id],
    );
    const adminClaim = await claim(a);
    await pool.query("update public.profiles set is_admin=false where id=$1", [
      people.admin.id,
    ]);
    try {
      await deliverClaimedEmail(adminClaim, send);
      expect(send).not.toHaveBeenCalled();
      expect(
        (await one(pool, "select status from private.deliveries where id=$1", [
          a.id,
        ]))!.status,
      ).toBe("suppressed");
    } finally {
      await pool.query("update public.profiles set is_admin=true where id=$1", [
        people.admin.id,
      ]);
    }
  });
  it("filters before pagination, exposes expiration state and enforces admin MFA at the new endpoint", async () => {
    for (const who of ["owner", "other", "passwordAdmin", ""])
      expect((await call("/admin/credentials", who)).status, who).toBe(
        who ? 403 : 401,
      );
    const bulk = await rows(
      pool,
      "insert into public.credentials(user_id,kind,label,status) select $1,'qualification',$2,'pending' from generate_series(1,101) returning id",
      [people.owner.id, `Pagination ${tag}`],
    );
    credentials.push(...bulk.map((x) => x.id));
    const first = await call(
        `/admin/credentials?filter=pending&q=${encodeURIComponent(`Pagination ${tag}`)}`,
      ),
      last = await call(
        `/admin/credentials?filter=pending&q=${encodeURIComponent(`Pagination ${tag}`)}&page=5`,
      );
    expect(first.status).toBe(200);
    expect(first.data.total).toBe(101);
    expect(first.data.items).toHaveLength(25);
    expect(last.data.items).toHaveLength(1);
    expect(
      first.data.items.some((x: any) => x.id === last.data.items[0].id),
    ).toBe(false);
    expect((await call("/admin/credentials?filter=invalid")).status).toBe(400);
    expect((await call("/admin/credentials?page=0")).status).toBe(400);
    const due = await call(
      `/admin/credentials?filter=expiring&q=${encodeURIComponent(tag)}`,
    );
    expect(due.status).toBe(200);
    expect(
      due.data.items.every(
        (c: any) =>
          c.days_remaining >= 0 &&
          c.days_remaining <= 30 &&
          !c.has_replacement &&
          c.scan_cleared,
      ),
    ).toBe(true);
  });
  it("alerts the owner and other verification administrators on rejection without exposing the review note", async () => {
    const c = await fixture(pool, 90, "qualification");
    const response = await call(`/admin/credentials/${c.id}`, "admin", "POST", {
      status: "rejected",
      note: "Private synthetic evidence issue",
    });
    expect(response.status).toBe(200);
    const e = (await one(
      pool,
      "select * from private.outbox where resource_id=$1 and event_type='verification.rejected'",
      [c.id],
    ))!;
    const otherAdmin = (await one(
      pool,
      "select id from public.profiles where email=$1",
      [localDemoAdminEmail],
    ))!;
    expect(e.recipient_ids).toEqual(
      expect.arrayContaining([people.owner.id, otherAdmin.id]),
    );
    expect(e.recipient_ids).not.toContain(people.admin.id);
    expect(JSON.stringify(e.metadata)).not.toContain(
      "Private synthetic evidence issue",
    );
    const d = await note(e.id, otherAdmin.id);
    expect(
      (await one(pool, "select href from public.notifications where id=$1", [
        d.notification_id,
      ]))!.href,
    ).toBe("/verification?filter=all");
  });
});
