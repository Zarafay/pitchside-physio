import { localDemoPassword } from "../scripts/lib/local-demo.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { beforeAll, afterAll, describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { authAdmin, createAuthClient } from "../apps/api/src/auth.ts";
import { processEvents, deliverEmails } from "../apps/api/src/events.ts";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
import { scheduledBookingContext } from "../apps/api/src/booking-notifications.ts";

const people: Record<string, any> = {};
const users: string[] = [],
  jobs: string[] = [],
  bookings: string[] = [];
let org: string;
async function call(path: string, who = "poster", method = "GET", body?: any) {
  const r = await fetch(`http://127.0.0.1:4100/api/v1${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${people[who].token}`,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: r.status, data: await r.json() };
}
async function fixture(future = false) {
  const slot = jobs.length + 500;
  const j = await one(
    pool,
    `insert into public.jobs(owner_id,payer_id,organisation_id,title,sport,county,venue,starts_at,ends_at,arrival_at,status)
    values($1,$2,$3,'Synthetic completion authority fixture','Rugby','Dublin','Synthetic ground',now()+($4*interval '1 day'),now()+($4*interval '1 day')+interval '2 hours',now()+($4*interval '1 day')-interval '30 minutes','filled') returning *`,
    [people.poster.id, people.finance.id, org, future ? slot : -slot],
  );
  jobs.push(j!.id);
  const q = await one(
    pool,
    "insert into public.quotes(job_id,practitioner_id,amount,anonymous_label,status,job_version) values($1,$2,16000,'Practitioner QA','accepted',1) returning *",
    [j!.id, people.practitioner.id],
  );
  const b = await one(
    pool,
    `insert into public.bookings(job_id,quote_id,requester_id,practitioner_id,payer_id,status,payment_status,fee,starts_at,ends_at)
    values($1,$2,$3,$4,$5,'confirmed','paid',16000,$6,$7) returning *`,
    [
      j!.id,
      q!.id,
      people.poster.id,
      people.practitioner.id,
      people.finance.id,
      j!.arrival_at,
      j!.ends_at,
    ],
  );
  bookings.push(b!.id);
  return { ...b, job: j, quote: q };
}
async function restorePoster() {
  await pool.query(
    "insert into public.memberships(organisation_id,user_id,role) values($1,$2,'manager') on conflict(organisation_id,user_id) do update set role='manager'",
    [org, people.poster.id],
  );
}
async function endBooking(id: string) {
  await pool.query(
    "update public.bookings set status='cancelled' where id=$1",
    [id],
  );
}
// Leave room for this functional file regardless of Vitest file ordering.
// Runtime security tests retain their real limits and counters.
beforeAll(() => waitForSharedIPBudget({ api: 150, auth: 15, mfa: 10 }), 65000);
beforeAll(async () => {
  for (const role of ["owner", "poster", "finance", "practitioner"]) {
    const email = `completion-${randomUUID()}@example.test`;
    const password = localDemoPassword();
    const r = await authAdmin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });
    expect(r.error).toBeNull();
    const id = r.data.user!.id;
    users.push(id);
    await pool.query(
      "insert into public.profiles(id,email,full_name,profession,is_practitioner) values($1,$2,$3,$4,$5)",
      [
        id,
        email,
        `Completion QA ${role}`,
        role === "practitioner" ? "Physiotherapist" : "Club organiser",
        role === "practitioner",
      ],
    );
    const session = await createAuthClient().auth.signInWithPassword({
      email,
      password,
    });
    expect(session.error).toBeNull();
    people[role] = { id, email, token: session.data.session!.access_token };
  }
  const o = await call("/organisations", "owner", "POST", {
    name: "Synthetic completion authority club",
    county: "Dublin",
  });
  expect(o.status).toBe(201);
  org = o.data.id;
  await restorePoster();
  await pool.query(
    "insert into public.memberships(organisation_id,user_id,role) values($1,$2,'finance')",
    [org, people.finance.id],
  );
}, 30000);
afterAll(async () => {
  const captures: string[] = [];
  const ds = await rows(
    pool,
    "select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id join private.outbox e on e.id=n.event_id where e.resource_id=any($1::uuid[]) and d.smtp_message_id is not null",
    [bookings],
  );
  for (const d of ds) {
    const found = await findLocalCapture(d);
    if (found.outcome === "matched") captures.push(found.capture_id);
  }
  await transaction(async (db) => {
    const es = (
      await rows(
        db,
        "select id from private.outbox where resource_id=any($1::uuid[]) or actor_id=any($2::uuid[]) for update",
        [[...bookings, ...jobs, org].filter(Boolean), users],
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
      "delete from private.audit where resource_id=any($1::uuid[]) or actor_id=any($2::uuid[])",
      [[...bookings, ...jobs, org].filter(Boolean), users],
    );
    await db.query(
      "delete from public.cases where booking_id=any($1::uuid[])",
      [bookings],
    );
    await db.query(
      "delete from public.reschedule_requests where booking_id=any($1::uuid[])",
      [bookings],
    );
    await db.query(
      "delete from public.reviews where booking_id=any($1::uuid[])",
      [bookings],
    );
    for (const id of bookings)
      await db.query(
        "delete from private.schedule_receipts where key like $1",
        [`%:${id}:%`],
      );
    await db.query("delete from public.bookings where id=any($1::uuid[])", [
      bookings,
    ]);
    await db.query("delete from public.quotes where job_id=any($1::uuid[])", [
      jobs,
    ]);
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

describe("Booking completion authority and payer lifecycle", () => {
  it("limits confirmation to the job poster, enforces fixture end, and retains separate payer capabilities", async () => {
    const b = await fixture(true);
    try {
      for (const role of ["owner", "finance", "practitioner"]) {
        expect((await call(`/bookings/${b.id}`, role)).data.can_complete).toBe(
          false,
        );
        expect(
          (await call(`/bookings/${b.id}/complete`, role, "POST", {})).status,
        ).toBe(403);
      }
      expect(
        (await call(`/bookings/${b.id}`, "poster")).data.can_complete,
      ).toBe(true);
      expect(
        (await call(`/bookings/${b.id}/complete`, "poster", "POST", {})).status,
      ).toBe(409);
    } finally {
      await endBooking(b.id);
    }
  });
  it("refuses unpaid, refunded, held or open-case completion without changing state or emitting success", async () => {
    const b = await fixture();
    try {
      for (const [payment, payout] of [
        ["pending", "not_eligible"],
        ["refunded", "not_eligible"],
        ["paid", "paused"],
      ]) {
        await pool.query(
          "update public.bookings set payment_status=$2,payout_status=$3 where id=$1",
          [b.id, payment, payout],
        );
        expect(
          (await call(`/bookings/${b.id}/complete`, "poster", "POST", {}))
            .status,
        ).toBe(409);
      }
      await pool.query(
        "update public.bookings set payment_status='paid',payout_status='not_eligible' where id=$1",
        [b.id],
      );
      await pool.query(
        "insert into public.cases(booking_id,reporter_id,category,description) values($1,$2,'dispute','Synthetic open review')",
        [b.id, people.poster.id],
      );
      expect(
        (await call(`/bookings/${b.id}/complete`, "poster", "POST", {})).status,
      ).toBe(409);
      expect(
        (await one(pool, "select status from public.bookings where id=$1", [
          b.id,
        ]))!.status,
      ).toBe("confirmed");
      expect(
        await rows(
          pool,
          "select id from private.outbox where resource_id=$1 and event_type='booking.completed'",
          [b.id],
        ),
      ).toHaveLength(0);
    } finally {
      await endBooking(b.id);
    }
  });
  it("protects the poster's active completion obligation from removal or demotion, including a concurrent confirmation", async () => {
    const b = await fixture();
    try {
      for (const role of ["remove", "finance"])
        expect(
          (
            await call(
              `/organisations/${org}/members/${people.poster.id}`,
              "owner",
              "POST",
              { role },
            )
          ).status,
        ).toBe(409);
      expect(
        (
          await call(
            `/organisations/${org}/members/${people.poster.id}`,
            "owner",
            "POST",
            { role: "manager" },
          )
        ).status,
      ).toBe(200);
      const [completed, removed] = await Promise.all([
        call(`/bookings/${b.id}/complete`, "poster", "POST", {}),
        call(
          `/organisations/${org}/members/${people.poster.id}`,
          "owner",
          "POST",
          { role: "remove" },
        ),
      ]);
      expect(completed.status, completed.data.error).toBe(200);
      expect([200, 409]).toContain(removed.status);
      if (removed.status === 409)
        expect(
          (
            await call(
              `/organisations/${org}/members/${people.poster.id}`,
              "owner",
              "POST",
              { role: "remove" },
            )
          ).status,
        ).toBe(200);
      const detail = await call(`/bookings/${b.id}`);
      expect(detail.data.can_complete).toBe(false);
      expect(detail.data.can_review).toBe(true);
      expect(
        (
          await call(`/bookings/${b.id}/review`, "poster", "POST", {
            rating: 5,
            body: "Synthetic completed cover review",
          })
        ).status,
      ).toBe(200);
    } finally {
      await restorePoster();
      await endBooking(b.id);
    }
  });
  it("revokes legacy removed/demoted posters at the API and delayed completion notification boundary", async () => {
    const b = await fixture();
    try {
      await pool.query(
        "update public.bookings set starts_at=now()-interval '3 hours',ends_at=now()-interval '1 hour' where id=$1",
        [b.id],
      );
      const e = {
        event_type: "booking.completion_requested",
        resource_id: b.id,
        metadata: { schedule_version: b.schedule_version },
      };
      expect(
        await scheduledBookingContext(pool, e, people.poster.id),
      ).not.toBeNull();
      for (const role of ["finance", "remove"]) {
        if (role === "remove")
          await pool.query(
            "delete from public.memberships where organisation_id=$1 and user_id=$2",
            [org, people.poster.id],
          );
        else
          await pool.query(
            "update public.memberships set role=$3 where organisation_id=$1 and user_id=$2",
            [org, people.poster.id, role],
          );
        expect(
          (await call(`/bookings/${b.id}/complete`, "poster", "POST", {}))
            .status,
        ).toBe(403);
        const detail = await call(`/bookings/${b.id}`);
        expect(detail.data.can_complete).toBe(false);
        expect(detail.data.can_reschedule).toBe(false);
        expect(
          await scheduledBookingContext(pool, e, people.poster.id),
        ).toBeNull();
        expect(
          (
            await call(`/bookings/${b.id}/reschedule`, "poster", "POST", {
              starts_at: new Date(Date.now() + 90000000).toISOString(),
              ends_at: new Date(Date.now() + 99000000).toISOString(),
            })
          ).status,
        ).toBe(409);
      }
    } finally {
      await restorePoster();
      await endBooking(b.id);
    }
  });
  it("rejects quote selection after the original poster loses club authority", async () => {
    const b = await fixture(true);
    try {
      await endBooking(b.id);
      await pool.query(
        "update public.jobs set status='open',payer_id=$2 where id=$1",
        [b.job.id, people.poster.id],
      );
      await pool.query(
        "update public.quotes set status='pending' where id=$1",
        [b.quote.id],
      );
      await pool.query(
        "update public.memberships set role='finance' where organisation_id=$1 and user_id=$2",
        [org, people.poster.id],
      );
      const r = await call(`/quotes/${b.quote.id}/select`, "owner", "POST", {
        version: b.quote.version,
      });
      expect(r.status).toBe(409);
      expect(r.data.error).toContain("job poster");
    } finally {
      await restorePoster();
    }
  });
  it("confirms once under concurrent retries and delivers the assigned finance payer's completion email", async () => {
    const b = await fixture();
    const results = await Promise.all(
      [1, 2].map(() =>
        call(`/bookings/${b.id}/complete`, "poster", "POST", {}),
      ),
    );
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(
      await one(
        pool,
        "select status,payout_status from public.bookings where id=$1",
        [b.id],
      ),
    ).toEqual({ status: "completed", payout_status: "pending" });
    const es = await rows(
      pool,
      "select * from private.outbox where resource_id=$1 and event_type='booking.completed'",
      [b.id],
    );
    expect(es).toHaveLength(1);
    expect(es[0].recipient_ids.sort()).toEqual(users.slice().sort());
    expect(
      await rows(
        pool,
        "select id from private.audit where resource_id=$1 and event='booking.completion_confirmed'",
        [b.id],
      ),
    ).toHaveLength(1);
    let delivery: any;
    for (let i = 0; i < 60; i++) {
      await processEvents();
      await deliverEmails();
      delivery = await one(
        pool,
        "select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=$1 and n.user_id=$2 and d.channel='email'",
        [es[0].id, people.finance.id],
      );
      if (delivery?.status === "accepted") break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(delivery?.status).toBe("accepted");
    expect((await findLocalCapture(delivery)).outcome).toBe("matched");
    const notes = await call("/notifications", "finance");
    expect(notes.status).toBe(200);
    expect(JSON.stringify(notes.data)).toContain(es[0].id);
  }, 30000);
});
