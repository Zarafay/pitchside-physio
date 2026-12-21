import { localDemoPassword } from "../scripts/lib/local-demo.ts";
import { beforeAll, afterAll, describe, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one, rows, transaction, type DB } from "../apps/api/src/db.ts";
import { authAdmin, createAuthClient } from "../apps/api/src/auth.ts";
import {
  createProposal,
  expireReschedules,
  rescheduleContext,
} from "../apps/api/src/reschedule-lifecycle.ts";
import {
  processEvents,
  deliverEmails,
  deliverClaimedEmail,
} from "../apps/api/src/events.ts";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
import { deleteLocalCaptures } from "./helpers/local-captures.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
const people: Record<string, any> = {},
  users: string[] = [],
  jobs: string[] = [],
  bookings: string[] = [],
  org = randomUUID();
let slot = 300;
async function call(path: string, who = "poster", method = "GET", body?: any) {
  const r = await fetch("http://127.0.0.1:4100/api/v1" + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(people[who] ? { Authorization: `Bearer ${people[who].token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: r.status, data: await r.json() };
}
async function fixture(db: DB = pool, hours?: number) {
  const h = hours ?? ++slot * 24,
    j = (await one(
      db,
      `insert into public.jobs(owner_id,payer_id,organisation_id,title,sport,county,venue,starts_at,ends_at,arrival_at,status,contact_name,contact_phone)
 values($1,$2,$3,'Reschedule QA fixture','Rugby','Dublin','Private ground',now()+($4*interval '1 hour')+interval '30 minutes',now()+($4*interval '1 hour')+interval '2 hours',now()+($4*interval '1 hour'),'filled','PRIVATE CONTACT','PRIVATE PHONE') returning *`,
      [people.poster.id, people.finance.id, org, h],
    ))!;
  const q = (await one(
    db,
    "insert into public.quotes(job_id,practitioner_id,amount,anonymous_label,status,job_version) values($1,$2,16000,'Practitioner QA','accepted',1) returning id",
    [j.id, people.practitioner.id],
  ))!;
  const b = (await one(
    db,
    "insert into public.bookings(job_id,quote_id,requester_id,practitioner_id,payer_id,status,payment_status,fee,starts_at,ends_at,identity_revealed_at) select $1,$2,$3,$4,$5,'confirmed','paid',16000,arrival_at,ends_at,now() from public.jobs where id=$1 returning *",
    [j.id, q.id, people.poster.id, people.practitioner.id, people.finance.id],
  ))!;
  if (db === pool) {
    jobs.push(j.id);
    bookings.push(b.id);
  }
  return { ...b, organisation_id: org, job: j };
}
function proposed(b: any, hours = 6) {
  return {
    starts_at: new Date(
      +new Date(b.job.starts_at) + hours * 3600000,
    ).toISOString(),
    ends_at: new Date(+new Date(b.job.ends_at) + hours * 3600000).toISOString(),
  };
}
async function ask(b: any, who = "poster") {
  return call(`/bookings/${b.id}/reschedule`, who, "POST", proposed(b));
}
async function reply(r: any, accept = true, who = "practitioner") {
  return call(`/reschedules/${r.id}/respond`, who, "POST", { accept });
}
async function proposal(db: DB, b: any, values = proposed(b)) {
  return createProposal(db, b, people.poster, values.starts_at, values.ends_at);
}
async function local(fn: (db: DB, b: any) => Promise<void>, hours?: number) {
  const db = await pool.connect();
  await db.query("begin");
  try {
    await fn(db, await fixture(db, hours));
  } finally {
    await db.query("rollback");
    db.release();
  }
}
async function past(db: DB, id: string) {
  await db.query(
    "update public.reschedule_requests set expires_at=clock_timestamp()-interval '1 second' where id=$1",
    [id],
  );
}
async function event(db: DB, id: string, type: string) {
  return (await one(
    db,
    "select * from private.outbox where resource_id=$1 and event_type=$2 order by created_at desc,id desc limit 1",
    [id, type],
  ))!;
}
beforeAll(() => waitForSharedIPBudget({ api: 180, auth: 12, mfa: 5 }), 65000);
beforeAll(async () => {
  for (const name of ["poster", "owner", "finance", "practitioner", "other"]) {
    const email = `reschedule-${name}-${randomUUID()}@example.test`,
      password = localDemoPassword(),
      a = await authAdmin.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
      });
    expect(a.error).toBeNull();
    const id = a.data.user!.id;
    users.push(id);
    await pool.query(
      "insert into public.profiles(id,email,full_name,is_practitioner,profession,verification_status) values($1,$2,$3,$4,$5,'verified')",
      [
        id,
        email,
        `Reschedule QA ${name}`,
        name === "practitioner",
        name === "practitioner" ? "Physiotherapist" : "Club organiser",
      ],
    );
    const l = await createAuthClient().auth.signInWithPassword({
      email,
      password,
    });
    expect(l.error).toBeNull();
    people[name] = {
      ...(await one(pool, "select * from public.profiles where id=$1", [id])),
      token: l.data.session!.access_token,
    };
  }
  await pool.query(
    "insert into public.organisations(id,name,county) values($1,'Reschedule QA club','Dublin')",
    [org],
  );
  for (const [name, role] of [
    ["poster", "manager"],
    ["owner", "owner"],
    ["finance", "finance"],
  ])
    await pool.query(
      "insert into public.memberships(organisation_id,user_id,role) values($1,$2,$3)",
      [org, people[name].id, role],
    );
  await pool.query(
    "insert into public.credentials(user_id,kind,label,status,expires_at) values($1,'qualification','QA qualification','approved','2035-01-01'),($1,'insurance','QA insurance','approved','2035-01-01')",
    [people.practitioner.id],
  );
}, 30000);
afterAll(async () => {
  const captures = new Set<string>();
  await transaction(async (db) => {
    // Stop the live expiry/reminder scheduler from producing a new event after
    // the cleanup snapshot. Match its booking-before-job lock order.
    await db.query(
      "select id from public.bookings where id=any($1::uuid[]) order by id for update",
      [bookings],
    );
    await db.query(
      "select id from public.jobs where id=any($1::uuid[]) order by id for update",
      [jobs],
    );
    const es = (
      await rows(
        db,
        "select id from private.outbox where resource_id=any($1::uuid[]) or actor_id=any($2::uuid[]) for update",
        [[...jobs, ...bookings, org, ...users], users],
      )
    ).map((e) => e.id);
    for (const d of await rows(
      db,
      "select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id where (n.event_id=any($1::uuid[]) or n.user_id=any($2::uuid[])) and d.smtp_message_id is not null",
      [es, users],
    )) {
      const e = await findLocalCapture(d);
      if (e.outcome === "matched") captures.add(e.capture_id);
    }
    await db.query(
      "delete from private.deliveries where notification_id in(select id from public.notifications where event_id=any($1::uuid[]) or user_id=any($2::uuid[]))",
      [es, users],
    );
    await db.query(
      "delete from public.notifications where event_id=any($1::uuid[]) or user_id=any($2::uuid[])",
      [es, users],
    );
    await db.query("delete from private.outbox where id=any($1::uuid[])", [es]);
    await db.query(
      "delete from private.audit where resource_id=any($1::uuid[]) or actor_id=any($2::uuid[])",
      [[...jobs, ...bookings, org], users],
    );
    await db.query(
      "delete from public.reschedule_requests where booking_id=any($1::uuid[])",
      [bookings],
    );
    await db.query("delete from public.bookings where id=any($1::uuid[])", [
      bookings,
    ]);
    await db.query("delete from public.quotes where job_id=any($1::uuid[])", [
      jobs,
    ]);
    await db.query("delete from public.jobs where id=any($1::uuid[])", [jobs]);
    await db.query(
      "delete from public.credentials where user_id=any($1::uuid[])",
      [users],
    );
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
  await deleteLocalCaptures(captures);
  await pool.end();
}, 30000);

describe("reschedule deadline and notification lifecycle", () => {
  it("uses a provisional 24-hour deadline and snapshots original arrival and version", () =>
    local(async (db, b) => {
      const r = await proposal(db, b),
        saved = (await one(
          db,
          "select *,extract(epoch from(expires_at-created_at))/3600 hours from public.reschedule_requests where id=$1",
          [r.id],
        ))!;
      expect(+saved.hours).toBeCloseTo(24, 2);
      expect(saved.base_schedule_version).toBe(1);
      expect(+saved.original_arrival_at).toBe(+b.starts_at);
      expect(+saved.proposed_arrival_at).toBe(+b.starts_at + 6 * 3600000);
      expect(saved.policy_version).toBe("draft-v2");
      expect(
        (await one(
          db,
          "select r.original_starts_at=j.starts_at and r.original_arrival_at=b.starts_at exact_snapshot from public.reschedule_requests r join public.bookings b on b.id=r.booking_id join public.jobs j on j.id=b.job_id where r.id=$1",
          [r.id],
        ))!.exact_snapshot,
      ).toBe(true);
    }));
  it("bounds deadline by both original and proposed arrival rather than fixture start", () =>
    local(async (db, b) => {
      const values = proposed(b, -8),
        r = await proposal(db, b, values),
        saved = (await one(
          db,
          "select * from public.reschedule_requests where id=$1",
          [r.id],
        ))!;
      expect(+saved.expires_at).toBe(+saved.proposed_arrival_at);
      expect(+saved.expires_at).toBe(+b.starts_at - 8 * 3600000);
    }, 10));
  it("caps later proposals at original arrival and rejects a proposed arrival already in the past", () =>
    local(async (db, b) => {
      const r = await proposal(db, b);
      expect(
        +(await one(
          db,
          "select expires_at from public.reschedule_requests where id=$1",
          [r.id],
        ))!.expires_at,
      ).toBe(+b.starts_at);
      await past(db, r.id);
      await expireReschedules(db, b.id);
      await expect(
        proposal(db, b, {
          starts_at: new Date(Date.now() + 10 * 60000).toISOString(),
          ends_at: new Date(Date.now() + 3600000).toISOString(),
        }),
      ).rejects.toMatchObject({ status: 409 });
    }, 2));
  it("allows only the two booking parties to negotiate, not another manager, finance, stranger or proposer", async () => {
    const b = await fixture();
    for (const who of ["owner", "finance", "other", "guest"])
      expect((await ask(b, who)).status).toBe(
        who === "guest" ? 401 : who === "other" ? 403 : 409,
      );
    const r = await ask(b);
    expect(r.status).toBe(200);
    for (const who of ["poster", "owner", "finance", "other", "guest"])
      expect((await reply(r.data, true, who)).status).toBe(
        who === "guest" ? 401 : 403,
      );
    expect((await reply(r.data, false)).status).toBe(200);
  });
  it("expires exactly once, preserves booking/job times and exposes expiry before scheduler work", async () => {
    const b = await fixture(),
      r = (await ask(b)).data;
    await past(pool, r.id);
    const detail = await call(`/bookings/${b.id}`);
    expect(detail.data.reschedules[0].status).toBe("expired");
    await transaction((db) => expireReschedules(db, b.id));
    await transaction((db) => expireReschedules(db, b.id));
    expect(
      await one(
        pool,
        "select starts_at,ends_at,schedule_version from public.bookings where id=$1",
        [b.id],
      ),
    ).toEqual({
      starts_at: b.starts_at,
      ends_at: b.ends_at,
      schedule_version: 1,
    });
    expect(
      await one(
        pool,
        "select starts_at,arrival_at from public.jobs where id=$1",
        [b.job_id],
      ),
    ).toEqual({ starts_at: b.job.starts_at, arrival_at: b.job.arrival_at });
    expect(
      await rows(
        pool,
        "select id from private.outbox where resource_id=$1 and event_type='reschedule.expired'",
        [b.id],
      ),
    ).toHaveLength(1);
    expect((await reply(r)).status).toBe(409);
  });
  it("allows a new proposal after timeout and suppresses obsolete proposal/expiry notices", async () => {
    const b = await fixture(),
      first = (await ask(b)).data,
      old = await event(pool, b.id, "reschedule.proposed");
    await past(pool, first.id);
    const next = await ask(b);
    expect(next.status).toBe(200);
    expect(next.data.id).not.toBe(first.id);
    expect(
      (await one(
        pool,
        "select status from public.reschedule_requests where id=$1",
        [first.id],
      ))!.status,
    ).toBe("expired");
    expect(
      await rescheduleContext(pool, old, people.practitioner.id),
    ).toBeNull();
    expect(
      await rescheduleContext(
        pool,
        await event(pool, b.id, "reschedule.expired"),
        people.poster.id,
      ),
    ).toBeNull();
    expect((await reply(first)).status).toBe(409);
    expect((await reply(next.data, false)).status).toBe(200);
  });
  it("serializes two competing proposals and concurrent expiry/acceptance", async () => {
    const b = await fixture(),
      both = await Promise.all([ask(b), ask(b)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const r = both.find((x) => x.status === 200)!.data;
    await past(pool, r.id);
    const [response] = await Promise.all([
      reply(r),
      transaction((db) => expireReschedules(db, b.id)),
    ]);
    expect(response.status).toBe(409);
    const es = await rows(
      pool,
      "select event_type from private.outbox where resource_id=$1 and event_type in('reschedule.accepted','reschedule.expired')",
      [b.id],
    );
    expect(es.map((e) => e.event_type)).toEqual(["reschedule.expired"]);
  });
  it("checks database time after waiting for the booking lock and commits expiry before HTTP conflict", async () => {
    const b = await fixture(),
      r = (await ask(b)).data,
      db = await pool.connect();
    await db.query("begin");
    let pending: Promise<any> | undefined;
    try {
      const pid = (await one(db, "select pg_backend_pid() pid"))!.pid;
      await db.query("select 1 from public.bookings where id=$1 for update", [
        b.id,
      ]);
      await db.query(
        "update public.reschedule_requests set expires_at=clock_timestamp()+interval '250 milliseconds' where id=$1",
        [r.id],
      );
      pending = reply(r);
      let blocked = false;
      for (let n = 0; n < 100; n++) {
        blocked = !!(await one(
          pool,
          "select 1 from pg_stat_activity where $1=any(pg_blocking_pids(pid))",
          [pid],
        ));
        if (blocked) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(blocked).toBe(true);
      await db.query("select pg_sleep(0.3)");
      await db.query("commit");
      expect((await pending).status).toBe(409);
      expect(
        (await one(
          pool,
          "select status from public.reschedule_requests where id=$1",
          [r.id],
        ))!.status,
      ).toBe("expired");
      expect(
        (await one(
          pool,
          "select schedule_version from public.bookings where id=$1",
          [b.id],
        ))!.schedule_version,
      ).toBe(1);
    } finally {
      await db.query("rollback");
      db.release();
      await pending;
    }
  });
  it("accepts a live proposal once with preserved lead time and guarded decision notices", async () => {
    const b = await fixture(),
      r = (await ask(b)).data;
    expect((await reply(r)).status).toBe(200);
    expect((await reply(r)).status).toBe(409);
    const updated = (await one(
      pool,
      "select * from public.bookings where id=$1",
      [b.id],
    ))!;
    expect(+updated.starts_at).toBe(+b.starts_at + 6 * 3600000);
    expect(updated.schedule_version).toBe(2);
    const context = await rescheduleContext(
      pool,
      await event(pool, b.id, "reschedule.accepted"),
      people.finance.id,
    );
    expect(context?.body).toContain("Current arrival");
    expect(context?.body).not.toContain("PRIVATE");
  });
  it("invalidates changed schedules and lost poster authority without changing confirmed times", () =>
    local(async (db, b) => {
      const r = await proposal(db, b);
      await db.query(
        "update public.memberships set role='finance' where organisation_id=$1 and user_id=$2",
        [org, people.poster.id],
      );
      await expireReschedules(db, b.id);
      expect(
        await one(
          db,
          "select status,expiry_reason from public.reschedule_requests where id=$1",
          [r.id],
        ),
      ).toEqual({ status: "expired", expiry_reason: "authority_changed" });
      expect(
        await rescheduleContext(
          db,
          await event(db, b.id, "reschedule.expired"),
          people.poster.id,
        ),
      ).toBeNull();
      await db.query(
        "update public.memberships set role='manager' where organisation_id=$1 and user_id=$2",
        [org, people.poster.id],
      );
      const next = await proposal(db, b);
      await db.query(
        "update public.bookings set schedule_version=2 where id=$1",
        [b.id],
      );
      await expireReschedules(db, b.id);
      expect(
        (await one(
          db,
          "select expiry_reason from public.reschedule_requests where id=$1",
          [next.id],
        ))!.expiry_reason,
      ).toBe("booking_changed");
    }));
  it("rejects tampered event generation/audience and suppresses suspended recipients", () =>
    local(async (db, b) => {
      await proposal(db, b);
      const e = await event(db, b.id, "reschedule.proposed");
      expect(
        (await rescheduleContext(db, e, people.practitioner.id))?.body,
      ).toContain("Respond by:");
      expect(await rescheduleContext(db, e, people.other.id)).toBeNull();
      expect(
        await rescheduleContext(
          db,
          { ...e, metadata: { ...e.metadata, proposal_version: 999 } },
          people.practitioner.id,
        ),
      ).toBeNull();
      expect(
        await rescheduleContext(
          db,
          { ...e, metadata: {} },
          people.practitioner.id,
        ),
      ).toBeNull();
      await db.query(
        "update public.profiles set verification_status='suspended' where id=$1",
        [people.finance.id],
      );
      expect(await rescheduleContext(db, e, people.finance.id)).toBeNull();
    }));
  it("rolls back expiry and audit when the outbox fails", () =>
    local(async (db, b) => {
      const r = await proposal(db, b);
      await past(db, r.id);
      await db.query(
        `alter table private.outbox add constraint qa_reschedule_failure check(resource_id<>'${b.id}'::uuid or event_type<>'reschedule.expired') not valid`,
      );
      await db.query("savepoint expiry");
      await expect(expireReschedules(db, b.id)).rejects.toThrow();
      await db.query("rollback to savepoint expiry");
      expect(
        (await one(
          db,
          "select status from public.reschedule_requests where id=$1",
          [r.id],
        ))!.status,
      ).toBe("pending");
      expect(
        await one(
          db,
          "select 1 from private.audit where resource_id=$1 and event='reschedule.expired'",
          [b.id],
        ),
      ).toBeUndefined();
    }));
  it("makes progress beyond a full scheduler batch without timing out live proposals", () =>
    local(async (db) => {
      const ids: string[] = [];
      for (let n = 0; n < 105; n++) {
        const b = await fixture(db),
          r = await proposal(db, b);
        await past(db, r.id);
        ids.push(b.id);
      }
      const live = await fixture(db);
      await proposal(db, live);
      for (let n = 0; n < 3; n++) await expireReschedules(db);
      expect(
        (await one(
          db,
          "select count(*)::int n from public.reschedule_requests where booking_id=any($1::uuid[]) and status='expired'",
          [ids],
        ))!.n,
      ).toBe(105);
      expect(
        (await one(
          db,
          "select status from public.reschedule_requests where booking_id=$1",
          [live.id],
        ))!.status,
      ).toBe("pending");
    }));
  it("suppresses a claimed proposal email immediately before SMTP after timeout", async () => {
    const b = await fixture(),
      r = (await ask(b)).data,
      e = await event(pool, b.id, "reschedule.proposed");
    let d: any;
    await transaction(async (db) => {
      await db.query(
        "update private.outbox set processed_at=now() where id=$1",
        [e.id],
      );
      const n = (await one(
        db,
        "insert into public.notifications(event_id,user_id,title,body,href,category) values($1,$2,'Proposal','Review proposal',$3,'SERVICE') on conflict(event_id,user_id) do update set event_id=excluded.event_id returning id",
        [e.id, people.practitioner.id, `/bookings/${b.id}`],
      ))!;
      d = await one(
        db,
        "insert into private.deliveries(notification_id,user_id,channel,status,attempts,claim_token,claimed_at,lease_expires_at) values($1,$2,'email','sending',1,$3,now(),now()+interval '60 seconds') on conflict(notification_id,channel,delivery_role) do update set status='sending',attempts=1,claim_token=excluded.claim_token,claimed_at=now(),lease_expires_at=excluded.lease_expires_at returning *",
        [n.id, people.practitioner.id, randomUUID()],
      );
    });
    await past(pool, r.id);
    const send = vi.fn();
    await deliverClaimedEmail(d, send);
    expect(send).not.toHaveBeenCalled();
    expect(
      (await one(pool, "select status from private.deliveries where id=$1", [
        d.id,
      ]))!.status,
    ).toBe("suppressed");
  });
  it("delivers actionable proposal and informational expiry through inbox and local SMTP", async () => {
    const b = await fixture(),
      r = (await ask(b)).data;
    async function delivered(type: string) {
      const e = await event(pool, b.id, type);
      let d: any;
      for (let n = 0; n < 30; n++) {
        await processEvents();
        await deliverEmails();
        d = await one(
          pool,
          "select d.*,n.body,n.href from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=$1 and d.user_id=$2 and d.channel='email'",
          [e.id, people.practitioner.id],
        );
        if (d?.status === "accepted") break;
      }
      expect(d?.status).toBe("accepted");
      expect((await findLocalCapture(d)).outcome).toBe("matched");
      expect(d.body).not.toContain("PRIVATE");
      expect(d.href).toBe(`/bookings/${b.id}`);
      return d;
    }
    expect((await delivered("reschedule.proposed")).body).toContain(
      "Respond by:",
    );
    await past(pool, r.id);
    await transaction((db) => expireReschedules(db, b.id));
    expect((await delivered("reschedule.expired")).body).toContain(
      "did not change",
    );
  }, 30000);
});
