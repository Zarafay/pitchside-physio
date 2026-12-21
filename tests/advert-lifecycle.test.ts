import { localDemoPassword } from "../scripts/lib/local-demo.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { beforeAll, afterAll, describe, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one, rows, transaction, type DB } from "../apps/api/src/db.ts";
import { authAdmin, createAuthClient } from "../apps/api/src/auth.ts";
import {
  advertReminderDays,
  scheduleAdvertReminders,
  advertNotificationContext,
  payAdvert,
} from "../apps/api/src/advert-lifecycle.ts";
import { expireOpportunities } from "../apps/api/src/scheduler.ts";
import {
  processEvents,
  deliverEmails,
  deliverClaimedEmail,
} from "../apps/api/src/events.ts";
import { getJob } from "../apps/api/src/domain.ts";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
const capturedIds = new Set<string>();
const people: Record<string, any> = {},
  users: string[] = [],
  jobs: string[] = [],
  tag = randomUUID();
let org: string;
async function call(path: string, who = "owner", method = "GET", body?: any) {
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
async function fixture(db: DB = pool) {
  const j = (await one(
    db,
    `insert into public.jobs(owner_id,payer_id,organisation_id,title,sport,county,venue,starts_at,ends_at,arrival_at,cover_type,status,description) values($1,$1,$2,$3,'Rugby','Dublin','Synthetic ground',now()+interval '60 days',now()+interval '120 days',now()+interval '60 days','seasonal','awaiting_payment','Synthetic ongoing role for lifecycle testing') returning *`,
    [people.owner.id, org, `Advert QA ${tag}`],
  ))!;
  jobs.push(j.id);
  return j;
}
async function publish(id: string) {
  const r = await call(`/jobs/${id}/advert-payment`, "owner", "POST", {
    simulate: true,
  });
  expect(r.status, r.data.error).toBe(200);
  return (await one(pool, "select * from public.jobs where id=$1", [id]))!;
}
async function lapse(id: string) {
  await pool.query(
    "update public.jobs set application_deadline=now()-interval '1 hour',advert_expires_at=now()-interval '1 hour' where id=$1",
    [id],
  );
  await transaction((db) => expireOpportunities(db, id));
}
async function event(id: string, type = "advert.expiry_reminder") {
  return (await one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type=$2 order by created_at desc,id desc limit 1",
    [id, type],
  ))!;
}
async function delivery(e: any, uid = people.owner.id) {
  for (let i = 0; i < 40; i++) {
    await processEvents();
    const d = await one(
      pool,
      "select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=$1 and n.user_id=$2 and d.channel='email'",
      [e.id, uid],
    );
    if (d) return d;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw Error("Missing advert delivery");
}
// Leave room for this functional file regardless of Vitest file ordering.
// Runtime security tests retain their real limits and counters.
beforeAll(() => waitForSharedIPBudget({ api: 150, auth: 15, mfa: 10 }), 65000);
beforeAll(async () => {
  for (const role of ["owner", "manager", "finance", "candidate"]) {
    const email = `advert-${role}-${tag}@example.test`,
      password = localDemoPassword();
    const r = await authAdmin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });
    expect(r.error).toBeNull();
    const id = r.data.user!.id;
    users.push(id);
    await pool.query(
      "insert into public.profiles(id,email,full_name,profession,is_practitioner) values($1,$2,$3,'Physiotherapist',$4)",
      [id, email, `Advert QA ${role}`, role === "candidate"],
    );
    const login = await createAuthClient().auth.signInWithPassword({
      email,
      password,
    });
    expect(login.error).toBeNull();
    people[role] = { id, email, token: login.data.session!.access_token };
  }
  const o = (await one(
    pool,
    "insert into public.organisations(name,county) values($1,'Dublin') returning id",
    [`Advert QA ${tag}`],
  ))!;
  org = o.id;
  for (const role of ["owner", "manager", "finance"])
    await pool.query(
      "insert into public.memberships(organisation_id,user_id,role) values($1,$2,$3)",
      [org, people[role].id, role],
    );
}, 30000);
afterAll(async () => {
  const captures: string[] = [...capturedIds];
  const ds = await rows(
    pool,
    "select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id join private.outbox e on e.id=n.event_id where e.resource_id=any($1::uuid[]) or d.user_id=any($2::uuid[])",
    [jobs, users],
  );
  for (const d of ds) {
    const c = await findLocalCapture(d);
    if (c.outcome === "matched") captures.push(c.capture_id);
  }
  await transaction(async (db) => {
    const es = (
      await rows(
        db,
        "select id from private.outbox where resource_id=any($1::uuid[]) or actor_id=any($2::uuid[]) for update",
        [jobs, users],
      )
    ).map((x) => x.id);
    await db.query(
      "select id from public.jobs where id=any($1::uuid[]) order by id for update",
      [jobs],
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
      "delete from private.audit where resource_id=any($1::uuid[]) or actor_id=any($2::uuid[])",
      [jobs, users],
    );
    await db.query(
      "delete from private.schedule_receipts where key like any($1::text[])",
      [jobs.map((id) => `advert.%:${id}:%`)],
    );
    await db.query("delete from public.payments where job_id=any($1::uuid[])", [
      jobs,
    ]);
    await db.query(
      "delete from public.applications where job_id=any($1::uuid[])",
      [jobs],
    );
    await db.query("delete from public.jobs where id=any($1::uuid[])", [jobs]);
    await db.query("delete from public.memberships where organisation_id=$1", [
      org,
    ]);
    await db.query("delete from public.organisations where id=$1", [org]);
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
describe("Paid advert periods, renewal and expiry notifications", () => {
  it("accepts optional cutoff through creation and rejects fixture or past cutoffs", async () => {
    const future = (days: number) =>
      new Date(Date.now() + days * 86400000).toISOString();
    const body = {
      title: "Synthetic advert cutoff input",
      sport: "Rugby",
      county: "Dublin",
      venue: "Synthetic ground",
      starts_at: future(60),
      arrival_at: future(59),
      ends_at: future(120),
      cover_type: "yearly",
      description: "Synthetic ongoing role responsibilities",
      requested_application_deadline: future(4),
    };
    const r = await call("/jobs", "owner", "POST", body);
    expect(r.status, r.data.error).toBe(201);
    jobs.push(r.data.id);
    expect(r.data.requested_application_deadline).toBe(
      body.requested_application_deadline,
    );
    expect(r.data.application_deadline).toBeNull();
    for (const patch of [
      { cover_type: "fixture" },
      { requested_application_deadline: future(-1) },
      { requested_application_deadline: future(121) },
    ])
      expect(
        (await call("/jobs", "owner", "POST", { ...body, ...patch })).status,
      ).toBe(400);
  });
  it("caps applications at the role end and refuses to renew an ended role", async () => {
    const j = await fixture();
    await pool.query(
      "update public.jobs set starts_at=now()+interval '1 day',arrival_at=now()+interval '1 day',ends_at=now()+interval '2 days' where id=$1",
      [j.id],
    );
    const p = await publish(j.id);
    expect(+p.application_deadline).toBe(+p.ends_at);
    expect(+p.advert_expires_at).toBeGreaterThan(+p.ends_at);
    await pool.query(
      "update public.jobs set starts_at=now()-interval '2 days',arrival_at=now()-interval '2 days',ends_at=now()-interval '1 day' where id=$1",
      [j.id],
    );
    await lapse(j.id);
    expect(
      (
        await call(`/jobs/${j.id}/advert-renewal`, "owner", "POST", {
          simulate: true,
          expected_cycle: 1,
        })
      ).status,
    ).toBe(409);
  });
  it("keeps a requested cutoff separate from the paid period, caps edits and charges publication once", async () => {
    const j = await fixture();
    await pool.query(
      "update public.jobs set requested_application_deadline=now()+interval '5 days' where id=$1",
      [j.id],
    );
    const r = await Promise.all([publish(j.id), publish(j.id)]);
    expect(r[0].advert_cycle).toBe(1);
    expect(+r[0].application_deadline).toBe(
      +r[0].requested_application_deadline,
    );
    expect(+r[0].advert_expires_at).toBeGreaterThan(+r[0].application_deadline);
    expect(
      await rows(pool, "select id from public.payments where job_id=$1", [
        j.id,
      ]),
    ).toHaveLength(1);
    const edit = await call(`/jobs/${j.id}`, "owner", "PATCH", {
      requested_application_deadline: new Date(
        Date.now() + 50 * 86400000,
      ).toISOString(),
      advert_expires_at: new Date(Date.now() + 200 * 86400000).toISOString(),
    });
    expect(edit.status, edit.data.error).toBe(200);
    const after = (await one(pool, "select * from public.jobs where id=$1", [
      j.id,
    ]))!;
    expect(+after.application_deadline).toBe(+r[0].advert_expires_at);
    expect(+after.advert_expires_at).toBe(+r[0].advert_expires_at);
  });
  it("validates requested deadlines and rejects stale, closed, removed or early renewal", async () => {
    const j = await fixture();
    await publish(j.id);
    const body = { simulate: true, expected_cycle: 1 };
    expect(
      (await call(`/jobs/${j.id}/advert-renewal`, "owner", "POST", body))
        .status,
    ).toBe(409);
    await lapse(j.id);
    for (const patch of [
      { requested_application_deadline: "invalid" },
      {
        requested_application_deadline: new Date(
          Date.now() - 1000,
        ).toISOString(),
      },
      {
        requested_application_deadline: new Date(
          Date.now() + 200 * 86400000,
        ).toISOString(),
      },
      { expected_cycle: 0 },
      { amount: 1 },
    ])
      expect(
        (
          await call(`/jobs/${j.id}/advert-renewal`, "owner", "POST", {
            ...body,
            ...patch,
          })
        ).status,
      ).toBe(400);
    await pool.query("update public.jobs set status='closed' where id=$1", [
      j.id,
    ]);
    expect(
      (await call(`/jobs/${j.id}/advert-renewal`, "owner", "POST", body))
        .status,
    ).toBe(409);
    await pool.query(
      "update public.jobs set status='expired',removed_at=now(),removed_by=owner_id,removal_reason='Synthetic moderation removal' where id=$1",
      [j.id],
    );
    expect(
      (await call(`/jobs/${j.id}/advert-renewal`, "owner", "POST", body))
        .status,
    ).toBe(409);
    expect(
      await rows(pool, "select id from public.payments where job_id=$1", [
        j.id,
      ]),
    ).toHaveLength(1);
  });
  it("renews once under concurrency, preserves shortlisted applications and rejects mismatched retry details", async () => {
    const j = await fixture();
    await publish(j.id);
    await pool.query(
      "insert into public.applications(job_id,practitioner_id,rates,availability,message,status) values($1,$2,'€50/hour','Weekends','Synthetic private application','shortlisted')",
      [j.id, people.candidate.id],
    );
    await lapse(j.id);
    const old = await event(j.id, "advert.expired");
    const body = { simulate: true, expected_cycle: 1 };
    const result = await Promise.all([
      call(`/jobs/${j.id}/advert-renewal`, "owner", "POST", body),
      call(`/jobs/${j.id}/advert-renewal`, "manager", "POST", body),
    ]);
    expect(result.map((x) => x.status)).toEqual([200, 200]);
    expect(result.map((x) => x.data.replayed).sort()).toEqual([false, true]);
    const updated = (await one(pool, "select * from public.jobs where id=$1", [
      j.id,
    ]))!;
    expect(updated.advert_cycle).toBe(2);
    expect(updated.status).toBe("open");
    expect(
      await rows(pool, "select id from public.payments where job_id=$1", [
        j.id,
      ]),
    ).toHaveLength(2);
    expect(
      (await one(
        pool,
        "select status from public.applications where job_id=$1",
        [j.id],
      ))!.status,
    ).toBe("shortlisted");
    expect(
      await advertNotificationContext(pool, old, people.owner.id),
    ).toBeNull();
    expect(
      (
        await call(`/jobs/${j.id}/advert-renewal`, "owner", "POST", {
          ...body,
          requested_application_deadline: new Date(
            Date.now() + 86400000,
          ).toISOString(),
        })
      ).status,
    ).toBe(409);
  });
  it("allows only current owner/manager membership, including membership removal serialized before renewal", async () => {
    const j = await fixture();
    await publish(j.id);
    await lapse(j.id);
    for (const role of ["finance", "candidate", "anonymous"])
      expect(
        (
          await call(`/jobs/${j.id}/advert-renewal`, role, "POST", {
            simulate: true,
            expected_cycle: 1,
          })
        ).status,
      ).toBe(role === "anonymous" ? 401 : 403);
    const db = await pool.connect();
    try {
      await db.query("begin");
      await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
        `organisation:${org}`,
      ]);
      await db.query(
        "delete from public.memberships where organisation_id=$1 and user_id=$2",
        [org, people.manager.id],
      );
      const pending = call(`/jobs/${j.id}/advert-renewal`, "manager", "POST", {
        simulate: true,
        expected_cycle: 1,
      });
      await db.query("commit");
      expect((await pending).status).toBe(403);
    } finally {
      await db.query("rollback");
      db.release();
      await pool.query(
        "insert into public.memberships(organisation_id,user_id,role) values($1,$2,'manager') on conflict do nothing",
        [org, people.manager.id],
      );
    }
    expect(
      await rows(pool, "select id from public.payments where job_id=$1", [
        j.id,
      ]),
    ).toHaveLength(1);
  });
  it("rolls back payment, period, audit and notifications together", async () => {
    const j = await fixture();
    const db = await pool.connect();
    try {
      await db.query("begin");
      await payAdvert(
        db,
        await getJob(db, j.id, true),
        people.owner.id,
        false,
        0,
        null,
      );
      expect(
        await rows(db, "select id from public.payments where job_id=$1", [
          j.id,
        ]),
      ).toHaveLength(1);
      await db.query("rollback");
    } finally {
      db.release();
    }
    expect(
      (await one(pool, "select advert_cycle from public.jobs where id=$1", [
        j.id,
      ]))!.advert_cycle,
    ).toBe(0);
    expect(
      await rows(pool, "select id from public.payments where job_id=$1", [
        j.id,
      ]),
    ).toHaveLength(0);
    expect(
      await rows(pool, "select id from private.outbox where resource_id=$1", [
        j.id,
      ]),
    ).toHaveLength(0);
  });
  it("selects only the current reminder window and rejects past, closed or removed adverts", () => {
    const now = new Date("2030-01-01T00:00:00Z");
    for (const [hours, want] of [
      [192, null],
      [168, 7],
      [48, 7],
      [24, 1],
      [1, 1],
      [0, null],
      [-1, null],
    ]) {
      const j = {
        cover_type: "seasonal",
        status: "open",
        application_deadline: new Date(+now + hours! * 3600000),
      };
      expect(advertReminderDays(j, now)).toBe(want);
      expect(advertReminderDays({ ...j, status: "closed" }, now)).toBeNull();
      expect(advertReminderDays({ ...j, removed_at: now }, now)).toBeNull();
    }
  });
  it("schedules once per current cutoff/period and suppresses obsolete dates and removed managers", async () => {
    const j = await fixture();
    await publish(j.id);
    await pool.query(
      "update public.jobs set application_deadline=now()+interval '5 days' where id=$1",
      [j.id],
    );
    await Promise.all([
      transaction((db) => scheduleAdvertReminders(db, j.id)),
      transaction((db) => scheduleAdvertReminders(db, j.id)),
    ]);
    let e = await event(j.id);
    expect(e.metadata.reminder_days).toBe(7);
    expect(e.recipient_ids.sort()).toEqual(
      [people.owner.id, people.manager.id].sort(),
    );
    expect(
      await rows(
        pool,
        "select id from private.outbox where resource_id=$1 and event_type='advert.expiry_reminder'",
        [j.id],
      ),
    ).toHaveLength(1);
    expect(
      await advertNotificationContext(pool, e, people.candidate.id),
    ).toBeNull();
    await pool.query(
      "update public.jobs set application_deadline=now()+interval '12 hours' where id=$1",
      [j.id],
    );
    expect(
      await advertNotificationContext(pool, e, people.owner.id),
    ).toBeNull();
    await transaction((db) => scheduleAdvertReminders(db, j.id));
    e = await event(j.id);
    expect(e.metadata.reminder_days).toBe(1);
    await pool.query(
      "update public.memberships set role='finance' where organisation_id=$1 and user_id=$2",
      [org, people.manager.id],
    );
    try {
      expect(
        await advertNotificationContext(pool, e, people.manager.id),
      ).toBeNull();
    } finally {
      await pool.query(
        "update public.memberships set role='manager' where organisation_id=$1 and user_id=$2",
        [org, people.manager.id],
      );
    }
  });
  it("captures local reminder mail and suppresses an already claimed reminder after renewal", async () => {
    const j = await fixture();
    await publish(j.id);
    await pool.query(
      "update public.jobs set application_deadline=now()+interval '12 hours' where id=$1",
      [j.id],
    );
    await transaction((db) => scheduleAdvertReminders(db, j.id));
    const e = await event(j.id),
      d = await delivery(e);
    for (let i = 0; i < 10; i++) {
      await deliverEmails();
      if (
        (await one(pool, "select status from private.deliveries where id=$1", [
          d.id,
        ]))!.status === "accepted"
      )
        break;
    }
    const sent = (await one(
      pool,
      "select * from private.deliveries where id=$1",
      [d.id],
    ))!;
    expect(sent.status).toBe("accepted");
    const capture = await findLocalCapture(sent);
    expect(capture.outcome).toBe("matched");
    if (capture.outcome === "matched") capturedIds.add(capture.capture_id);
    const token = randomUUID(),
      claimed = await one(
        pool,
        "update private.deliveries set status='sending',claimed_at=now(),claim_token=$2,lease_expires_at=now()+interval '60 seconds',smtp_started_at=null,smtp_message_id=null,smtp_recipient=null,smtp_content_hash=null,provider_id=null,attempts=attempts+1 where id=$1 returning id,claim_token,attempts",
        [d.id, token],
      );
    await lapse(j.id);
    expect(
      (
        await call(`/jobs/${j.id}/advert-renewal`, "owner", "POST", {
          simulate: true,
          expected_cycle: 1,
        })
      ).status,
    ).toBe(200);
    const send = vi.fn();
    await deliverClaimedEmail(claimed as any, send);
    expect(send).not.toHaveBeenCalled();
    expect(
      (await one(pool, "select status from private.deliveries where id=$1", [
        d.id,
      ]))!.status,
    ).toBe("suppressed");
  });
  it("does not let 100 already-receipted adverts starve another due reminder", async () => {
    const db = await pool.connect();
    try {
      await db.query("begin");
      const ids: string[] = [];
      for (let i = 0; i < 101; i++) {
        const j = await fixture(db);
        ids.push(j.id);
        await db.query(
          "update public.jobs set status='open',advert_cycle=1,application_deadline=now()+interval '12 hours' where id=$1",
          [j.id],
        );
        if (i < 100) await scheduleAdvertReminders(db, j.id);
      }
      await scheduleAdvertReminders(db);
      expect(
        await one(
          db,
          "select id from private.outbox where resource_id=$1 and event_type='advert.expiry_reminder'",
          [ids[100]],
        ),
      ).toBeDefined();
    } finally {
      await db.query("rollback");
      db.release();
    }
  });
});
