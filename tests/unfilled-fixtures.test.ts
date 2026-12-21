import { localDemoPassword } from "../scripts/lib/local-demo.ts";
import { afterAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one, rows, transaction, type DB } from "../apps/api/src/db.ts";
import {
  scheduleUnfilledFixtures,
  unfilledReminderHours,
  unfilledReminderContext,
} from "../apps/api/src/unfilled-fixtures.ts";
import {
  processEvents,
  deliverEmails,
  deliverClaimedEmail,
} from "../apps/api/src/events.ts";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
import { createAuthClient } from "../apps/api/src/auth.ts";
const committed: string[] = [];
async function fixture(db: DB, hours = 20) {
  const owner = (await one(
    db,
    "select id from public.profiles where email='club@example.test'",
  ))!.id;
  const other = (await one(
    db,
    "select id from public.profiles where email='physio@example.test'",
  ))!.id;
  const j = (await one(
    db,
    `insert into public.jobs(owner_id,payer_id,title,sport,county,venue,arrival_at,starts_at,ends_at,status,contact_name,contact_phone)
 values($1,$1,'Unfilled reminder QA','Rugby','Dublin','Synthetic ground',now()+($2*interval '1 hour'),now()+(($2+1)*interval '1 hour'),now()+(($2+3)*interval '1 hour'),'open','Private contact','Private phone') returning *`,
    [owner, hours],
  ))!;
  return { id: j.id, owner, other, j };
}
async function withFixture(
  fn: (db: DB, f: Awaited<ReturnType<typeof fixture>>) => Promise<void>,
) {
  const db = await pool.connect();
  await db.query("begin");
  try {
    await fn(db, await fixture(db));
  } finally {
    await db.query("rollback");
    db.release();
  }
}
async function events(db: DB, id: string) {
  return rows(
    db,
    "select * from private.outbox where resource_id=$1 and event_type='job.unfilled_reminder' order by created_at,id",
    [id],
  );
}
async function move(db: DB, id: string, hours: number) {
  await db.query(
    "update public.jobs set arrival_at=now()+($2*interval '1 hour'),starts_at=now()+(($2+1)*interval '1 hour'),ends_at=now()+(($2+3)*interval '1 hour') where id=$1",
    [id, hours],
  );
}
afterAll(async () => {
  const captures: string[] = [];
  for (const d of await rows(
    pool,
    "select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id join private.outbox e on e.id=n.event_id where e.resource_id=any($1::uuid[]) and d.smtp_message_id is not null",
    [committed],
  )) {
    const c = await findLocalCapture(d);
    if (c.outcome === "matched") captures.push(c.capture_id);
  }
  await transaction(async (db) => {
    const es = (
      await rows(
        db,
        "select id from private.outbox where resource_id=any($1::uuid[]) for update",
        [committed],
      )
    ).map((e) => e.id);
    await db.query(
      "delete from private.deliveries where notification_id in(select id from public.notifications where event_id=any($1::uuid[]))",
      [es],
    );
    await db.query(
      "delete from public.notifications where event_id=any($1::uuid[])",
      [es],
    );
    await db.query("delete from private.outbox where id=any($1::uuid[])", [es]);
    await db.query(
      "delete from private.schedule_receipts where key like any($1::text[])",
      [committed.map((id) => `job.unfilled_reminder:${id}:%`)],
    );
    await db.query("delete from public.jobs where id=any($1::uuid[])", [
      committed,
    ]);
  });
  if (captures.length)
    await fetch("http://127.0.0.1:55424/api/v1/messages", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ IDs: captures }),
    });
  await pool.end();
});
describe("unfilled fixture notification lifecycle", () => {
  it("uses arrival, inclusive due thresholds and the current window only", () => {
    const now = new Date("2026-12-03T10:00:00Z"),
      j = {
        cover_type: "fixture",
        status: "open",
        arrival_at: "2026-12-04T10:00:00Z",
      };
    expect(unfilledReminderHours(j, now)).toBe(24);
    expect(
      unfilledReminderHours({ ...j, arrival_at: "2026-12-03T12:00:00Z" }, now),
    ).toBe(2);
    expect(
      unfilledReminderHours({ ...j, arrival_at: "2026-12-03T10:00:00Z" }, now),
    ).toBeNull();
    expect(
      unfilledReminderHours({ ...j, arrival_at: "2026-12-04T10:00:01Z" }, now),
    ).toBeNull();
    expect(
      unfilledReminderHours({ ...j, arrival_at: "invalid" }, now),
    ).toBeNull();
  });
  it("records each phase once without treating quotes as confirmed cover", () =>
    withFixture(async (db, f) => {
      await db.query(
        "insert into public.quotes(job_id,practitioner_id,amount,anonymous_label,status,job_version) values($1,$2,16000,'Practitioner QA','pending',1)",
        [f.id, f.other],
      );
      await scheduleUnfilledFixtures(db, f.id);
      await scheduleUnfilledFixtures(db, f.id);
      let es = await events(db, f.id);
      expect(es).toHaveLength(1);
      expect(es[0].recipient_ids).toEqual([f.owner]);
      expect(es[0].metadata.reminder_hours).toBe(24);
      await move(db, f.id, 1.5);
      await scheduleUnfilledFixtures(db, f.id);
      await scheduleUnfilledFixtures(db, f.id);
      es = await events(db, f.id);
      expect(es).toHaveLength(2);
      expect(
        es.map((e) => e.metadata.reminder_hours).sort((a, b) => a - b),
      ).toEqual([2, 24]);
      const current = es.find((e) => e.metadata.reminder_hours === 2);
      const c = await unfilledReminderContext(db, current, f.owner);
      expect(c?.body).toContain("Ireland time");
      expect(c?.body).toContain("payment");
      expect(c?.body).not.toContain("Private contact");
      expect(c?.body).not.toContain("Private phone");
      expect(c?.href).toBe(`/jobs/${f.id}`);
    }));
  it("does not catch up missed phases or send after arrival", () =>
    withFixture(async (db, f) => {
      await move(db, f.id, 1);
      await scheduleUnfilledFixtures(db, f.id);
      expect(
        (await events(db, f.id)).map((e) => e.metadata.reminder_hours),
      ).toEqual([2]);
      await move(db, f.id, -0.5);
      await scheduleUnfilledFixtures(db, f.id);
      expect(await events(db, f.id)).toHaveLength(1);
      expect(
        await unfilledReminderContext(db, (await events(db, f.id))[0], f.owner),
      ).toBeNull();
    }));
  it("suppresses reserved, filled, closed, removed and non-fixture opportunities", () =>
    withFixture(async (db, f) => {
      for (const status of ["reserved", "filled", "closed", "expired"]) {
        await db.query("update public.jobs set status=$2 where id=$1", [
          f.id,
          status,
        ]);
        await scheduleUnfilledFixtures(db, f.id);
      }
      await db.query(
        "update public.jobs set status='open',removed_at=now(),removed_by=owner_id,removal_reason='Synthetic removal' where id=$1",
        [f.id],
      );
      await scheduleUnfilledFixtures(db, f.id);
      await db.query(
        "update public.jobs set removed_at=null,removed_by=null,removal_reason=null,cover_type='seasonal' where id=$1",
        [f.id],
      );
      await scheduleUnfilledFixtures(db, f.id);
      expect(await events(db, f.id)).toHaveLength(0);
    }));
  it("defensively suppresses an open job with a live booking but allows a cancelled reservation", () =>
    withFixture(async (db, f) => {
      const q = (await one(
        db,
        "insert into public.quotes(job_id,practitioner_id,amount,anonymous_label,status,job_version) values($1,$2,16000,'Practitioner QA','pending',1) returning id",
        [f.id, f.other],
      ))!;
      await db.query(
        "insert into public.bookings(job_id,quote_id,requester_id,practitioner_id,payer_id,status,fee,starts_at,ends_at) values($1,$2,$3,$4,$3,'awaiting_payment',16000,now()+interval '500 days',now()+interval '500 days 2 hours')",
        [f.id, q.id, f.owner, f.other],
      );
      await scheduleUnfilledFixtures(db, f.id);
      expect(await events(db, f.id)).toHaveLength(0);
      await db.query(
        "update public.bookings set status='cancelled' where job_id=$1",
        [f.id],
      );
      await scheduleUnfilledFixtures(db, f.id);
      expect(await events(db, f.id)).toHaveLength(1);
    }));
  it("guards current requester authority, account state and exact audience", () =>
    withFixture(async (db, f) => {
      const org = (await one(
        db,
        "insert into public.organisations(name,county) values('Unfilled QA club','Dublin') returning id",
      ))!;
      await db.query("update public.jobs set organisation_id=$2 where id=$1", [
        f.id,
        org.id,
      ]);
      await db.query(
        "insert into public.memberships(organisation_id,user_id,role) values($1,$2,'manager'),($1,$3,'owner')",
        [org.id, f.owner, f.other],
      );
      await scheduleUnfilledFixtures(db, f.id);
      const e = (await events(db, f.id))[0];
      expect(await unfilledReminderContext(db, e, f.other)).toBeNull();
      expect(
        await unfilledReminderContext(
          db,
          { ...e, recipient_ids: [f.other] },
          f.other,
        ),
      ).toBeNull();
      await db.query(
        "update public.memberships set role='finance' where organisation_id=$1 and user_id=$2",
        [org.id, f.owner],
      );
      expect(await unfilledReminderContext(db, e, f.owner)).toBeNull();
      await db.query(
        "update public.memberships set role='manager' where organisation_id=$1 and user_id=$2",
        [org.id, f.owner],
      );
      await db.query(
        "update public.profiles set verification_status='suspended' where id=$1",
        [f.owner],
      );
      expect(await unfilledReminderContext(db, e, f.owner)).toBeNull();
      await db.query(
        "update public.profiles set verification_status='pending',account_state='closed' where id=$1",
        [f.owner],
      );
      expect(await unfilledReminderContext(db, e, f.owner)).toBeNull();
    }));
  it("invalidates old versions, phase, arrival and malformed metadata before fanout", () =>
    withFixture(async (db, f) => {
      await scheduleUnfilledFixtures(db, f.id);
      const e = (await events(db, f.id))[0];
      await db.query("update public.jobs set version=version+1 where id=$1", [
        f.id,
      ]);
      expect(await unfilledReminderContext(db, e, f.owner)).toBeNull();
      await scheduleUnfilledFixtures(db, f.id);
      const current = (await events(db, f.id)).find(
        (x) => x.metadata.job_version === 2,
      );
      expect(
        await unfilledReminderContext(db, current, f.owner),
      ).not.toBeNull();
      expect(
        await unfilledReminderContext(
          db,
          { ...current, metadata: {} },
          f.owner,
        ),
      ).toBeNull();
      await move(db, f.id, 1);
      expect(await unfilledReminderContext(db, current, f.owner)).toBeNull();
      const changed = (await one(db, "select * from public.jobs where id=$1", [
        f.id,
      ]))!;
      expect(
        await unfilledReminderContext(
          db,
          {
            ...current,
            metadata: {
              ...current.metadata,
              arrival_at: new Date(changed.arrival_at).toISOString(),
            },
          },
          f.owner,
        ),
      ).toBeNull();
    }));
  it("rolls back its receipt when the outbox write fails", () =>
    withFixture(async (db, f) => {
      await db.query(
        `alter table private.outbox add constraint qa_unfilled_failure check(event_type<>'job.unfilled_reminder' or resource_id<>'${f.id}'::uuid) not valid`,
      );
      await db.query("savepoint failed_schedule");
      await expect(scheduleUnfilledFixtures(db, f.id)).rejects.toThrow();
      await db.query("rollback to savepoint failed_schedule");
      expect(
        await one(db, "select 1 from private.schedule_receipts where key=$1", [
          `job.unfilled_reminder:${f.id}:1:24`,
        ]),
      ).toBeUndefined();
      await db.query(
        "alter table private.outbox drop constraint qa_unfilled_failure",
      );
      await scheduleUnfilledFixtures(db, f.id);
      expect(await events(db, f.id)).toHaveLength(1);
    }));
  it("makes progress beyond a full processed batch", async () => {
    const db = await pool.connect();
    await db.query("begin");
    try {
      const ids: string[] = [];
      for (let i = 0; i < 105; i++) ids.push((await fixture(db)).id);
      await scheduleUnfilledFixtures(db);
      await scheduleUnfilledFixtures(db);
      await scheduleUnfilledFixtures(db);
      expect(
        (await one(
          db,
          "select count(*)::int n from private.outbox where resource_id=any($1::uuid[]) and event_type='job.unfilled_reminder'",
          [ids],
        ))!.n,
      ).toBe(105);
    } finally {
      await db.query("rollback");
      db.release();
    }
  });
  it("suppresses a claimed email if the job is filled before SMTP", async () => {
    const f = await transaction(async (db) => {
      const f = await fixture(db);
      committed.push(f.id);
      await scheduleUnfilledFixtures(db, f.id);
      const e = (await events(db, f.id))[0];
      await db.query(
        "update private.outbox set processed_at=now() where id=$1",
        [e.id],
      );
      const n = (await one(
        db,
        "insert into public.notifications(event_id,user_id,title,body,href,category) values($1,$2,'Unfilled fixture','Old reminder',$3,'REMINDER') returning id",
        [e.id, f.owner, `/jobs/${f.id}`],
      ))!;
      const token = randomUUID(),
        d = (await one(
          db,
          "insert into private.deliveries(notification_id,user_id,channel,status,attempts,claim_token,claimed_at,lease_expires_at) values($1,$2,'email','sending',1,$3,now(),now()+interval '60 seconds') returning id",
          [n.id, f.owner, token],
        ))!;
      await db.query("update public.jobs set status='filled' where id=$1", [
        f.id,
      ]);
      return { id: d.id, attempts: 1, claim_token: token };
    });
    const send = vi.fn().mockResolvedValue({ messageId: "must-not-send" });
    await deliverClaimedEmail(f, send);
    expect(send).not.toHaveBeenCalled();
    expect(
      (await one(pool, "select status from private.deliveries where id=$1", [
        f.id,
      ]))!.status,
    ).toBe("suppressed");
  });
  it("emits one inbox/email with real local SMTP evidence and an authorized job link", async () => {
    const f = await transaction(async (db) => {
      const f = await fixture(db);
      committed.push(f.id);
      await scheduleUnfilledFixtures(db, f.id);
      return f;
    });
    await Promise.all([
      transaction((db) => scheduleUnfilledFixtures(db, f.id)),
      transaction((db) => scheduleUnfilledFixtures(db, f.id)),
    ]);
    const es = await events(pool, f.id);
    expect(es).toHaveLength(1);
    let d: any;
    for (let i = 0; i < 30; i++) {
      await processEvents();
      await deliverEmails();
      d = await one(
        pool,
        "select d.*,n.body,n.href from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=$1 and d.channel='email'",
        [es[0].id],
      );
      if (d?.status === "accepted") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(d?.status).toBe("accepted");
    expect((await findLocalCapture(d)).outcome).toBe("matched");
    expect(d.body).toContain("still needs confirmed cover");
    expect(d.href).toBe(`/jobs/${f.id}`);
    expect(
      (await one(
        pool,
        "select count(*)::int n from public.notifications where event_id=$1",
        [es[0].id],
      ))!.n,
    ).toBe(1);
    const client = createAuthClient(),
      login = await client.auth.signInWithPassword({
        email: "club@example.test",
        password: localDemoPassword(),
      });
    expect(login.error).toBeNull();
    try {
      const r = await fetch(`http://127.0.0.1:4100/api/v1/jobs/${f.id}`, {
        headers: {
          Authorization: `Bearer ${login.data.session!.access_token}`,
        },
      });
      expect(r.status).toBe(200);
    } finally {
      await client.auth.signOut({ scope: "local" });
    }
  }, 20000);
});
