import fs from "node:fs";
import pg from "pg";
import { parse } from "dotenv";
import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, afterAll, it, expect } from "vitest";
import { pool, one, rows, transaction, type DB } from "../apps/api/src/db.ts";
import {
  createRefundFixture,
  paidRefundBooking,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import {
  reviewPractitionerBookings,
  maintainBookingEligibility,
  bookingEligibilityContext,
  bookingEligibilityView,
} from "../apps/api/src/booking-eligibility.ts";
import { canReceive } from "../apps/api/src/events.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { mobileNotificationRoute } from "../packages/contracts/src/notification-route.ts";
const runtime = new pg.Pool({
  connectionString: parse(fs.readFileSync(".env.local")).DATABASE_URL,
});
let f: RefundFixture, b: any, j: any, insurance: any;
const extras: string[] = [];
const state = (db = pool) =>
  one(
    db,
    "select * from private.booking_eligibility_state where booking_id=$1",
    [b.id],
  );
const events = (db = pool) =>
  rows(
    db,
    "select * from private.outbox where resource_id=$1 and event_type in('booking.eligibility_at_risk','booking.eligibility_recovered') order by created_at,id",
    [b.id],
  );
async function review(db: DB = pool) {
  if (db === pool)
    await transaction((tx) =>
      reviewPractitionerBookings(
        tx,
        f.people.practitioner.id,
        f.people.admin.id,
      ),
    );
  else
    await reviewPractitionerBookings(
      db,
      f.people.practitioner.id,
      f.people.admin.id,
    );
}
async function evidence(status: string) {
  await transaction(async (db) => {
    await db.query("update public.credentials set status=$2 where id=$1", [
      insurance.id,
      status,
    ]);
    await review(db);
  });
}
async function api(path: string, who = "requester", body?: any) {
  const r = await fetch("http://127.0.0.1:4100/api/v1" + path, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      ...(f.people[who]?.token
        ? { Authorization: "Bearer " + f.people[who].token }
        : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, data: await r.json() };
}
beforeAll(async () => {
  await waitForSharedIPBudget();
  f = await createRefundFixture();
  await pool.query(
    "update public.profiles set profession='Physiotherapist' where id=$1",
    [f.people.practitioner.id],
  );
  for (const kind of ["qualification", "insurance"]) {
    const c = await one(
      pool,
      "insert into public.credentials(user_id,kind,label,status,expires_at) values($1,$2,'PRIVATE BOOKING EVIDENCE','approved','2036-01-01') returning id",
      [f.people.practitioner.id, kind],
    );
    if (kind === "insurance") insurance = c;
  }
}, 65000);
beforeEach(async () => {
  await transaction(async (db) => {
    await db.query(
      "update public.bookings set status='cancelled' where id=any($1::uuid[])",
      [f.bookings],
    );
    await db.query(
      "update public.profiles set verification_status='verified',account_state='active',profession='Physiotherapist' where id=$1",
      [f.people.practitioner.id],
    );
    await db.query(
      "update public.credentials set status='approved',expires_at='2036-01-01' where user_id=$1",
      [f.people.practitioner.id],
    );
    await db.query("delete from public.availability_blocks where user_id=$1", [
      f.people.practitioner.id,
    ]);
  });
  ({ b, j } = await paidRefundBooking(f));
  await review();
});
afterAll(async () => {
  await pool.query("delete from public.credentials where user_id=$1", [
    f.people.practitioner.id,
  ]);
  await pool.query("delete from public.availability_blocks where user_id=$1", [
    f.people.practitioner.id,
  ]);
  await pool.query(
    "delete from public.memberships where organisation_id=any($1::uuid[])",
    [extras],
  );
  await pool.query(
    "update public.jobs set organisation_id=null where organisation_id=any($1::uuid[])",
    [extras],
  );
  await pool.query(
    "delete from public.organisations where id=any($1::uuid[])",
    [extras],
  );
  await cleanupRefundFixture(f);
  await runtime.end();
  await pool.end();
}, 30000);
it("silently initializes healthy bookings and persists one event for repeated risk checks", async () => {
  expect((await state()).phase).toBe("clear");
  expect(await events()).toHaveLength(0);
  await evidence("rejected");
  await review();
  await maintainBookingEligibility(b.id);
  expect((await events()).map((x) => x.event_type)).toEqual([
    "booking.eligibility_at_risk",
  ]);
});
it("records recovery and a later distinct risk episode without altering the booking", async () => {
  await evidence("rejected");
  await evidence("approved");
  await evidence("rejected");
  expect((await events()).map((x) => x.event_type)).toEqual([
    "booking.eligibility_at_risk",
    "booking.eligibility_recovered",
    "booking.eligibility_at_risk",
  ]);
  const current = await one(
    pool,
    "select status,payment_status,payout_status from public.bookings where id=$1",
    [b.id],
  );
  expect(current).toEqual({
    status: b.status,
    payment_status: b.payment_status,
    payout_status: b.payout_status,
  });
});
it("serializes concurrent reevaluations to one transition", async () => {
  await pool.query(
    "update public.credentials set status='rejected' where id=$1",
    [insurance.id],
  );
  await Promise.all([review(), review(), maintainBookingEligibility(b.id)]);
  expect(await events()).toHaveLength(1);
});
it("rolls back evidence, state, event and audit together when outbox insertion fails", async () => {
  const before = await state();
  const tx = await pool.connect();
  await tx.query("begin");
  try {
    await tx.query(
      "alter table private.outbox add constraint booking_risk_test_failure check(event_type<>'booking.eligibility_at_risk') not valid",
    );
    await tx.query(
      "update public.credentials set status='rejected' where id=$1",
      [insurance.id],
    );
    await expect(review(tx)).rejects.toThrow();
  } finally {
    await tx.query("rollback");
    tx.release();
  }
  expect((await state()).revision).toBe(before.revision);
  expect(await events()).toHaveLength(0);
  expect(
    (
      await one(pool, "select status from public.credentials where id=$1", [
        insurance.id,
      ])
    ).status,
  ).toBe("approved");
});
it("suppresses stale risk and recovery email/push revisions", async () => {
  await evidence("rejected");
  const risk = (await events())[0];
  for (const channel of ["email", "push"] as const)
    expect(
      await canReceive(
        pool,
        {
          event_id: risk.id,
          user_id: f.people.requester.id,
          email: f.people.requester.email,
        },
        channel,
      ),
    ).toBe(true);
  await evidence("approved");
  const recovery = (await events())[1];
  for (const channel of ["email", "push"])
    expect(
      await canReceive(
        pool,
        {
          event_id: risk.id,
          user_id: f.people.requester.id,
          email: f.people.requester.email,
        },
        channel as any,
      ),
    ).toBe(false);
  expect(
    await bookingEligibilityContext(pool, recovery, f.people.requester.id),
  ).not.toBeNull();
  await evidence("rejected");
  for (const channel of ["email", "push"])
    expect(
      await canReceive(
        pool,
        {
          event_id: recovery.id,
          user_id: f.people.requester.id,
          email: f.people.requester.email,
        },
        channel as any,
      ),
    ).toBe(false);
});
it("checks fresh evidence before reconciliation updates the state", async () => {
  await evidence("rejected");
  const e = (await events())[0];
  await pool.query(
    "update public.credentials set status='approved' where id=$1",
    [insurance.id],
  );
  expect(
    await bookingEligibilityContext(pool, e, f.people.requester.id),
  ).toBeNull();
  expect((await bookingEligibilityView(pool, b.id))!.at_risk).toBe(false);
});
it("binds notices to the exact schedule and permits one renewed warning after a change", async () => {
  await evidence("rejected");
  const old = (await events())[0];
  await pool.query(
    "update public.bookings set schedule_version=schedule_version+1 where id=$1",
    [b.id],
  );
  expect(
    await bookingEligibilityContext(pool, old, f.people.requester.id),
  ).toBeNull();
  await review();
  await review();
  expect(await events()).toHaveLength(2);
});
it("rejects raw time changes even without a version increment", async () => {
  await evidence("rejected");
  const e = (await events())[0];
  await pool.query(
    "update public.jobs set arrival_at=arrival_at-interval '1 minute' where id=$1",
    [j.id],
  );
  expect(
    await bookingEligibilityContext(pool, e, f.people.requester.id),
  ).toBeNull();
});
it("does not send upcoming-cover notices for cancelled or ended bookings", async () => {
  await evidence("rejected");
  const e = (await events())[0];
  await pool.query(
    "update public.bookings set status='cancelled' where id=$1",
    [b.id],
  );
  expect(
    await bookingEligibilityContext(pool, e, f.people.requester.id),
  ).toBeNull();
  await review();
  expect((await state()).phase).toBe("inactive");
  expect(await bookingEligibilityView(pool, b.id)).toBeNull();
  await pool.query(
    "update public.bookings set status='confirmed',starts_at=now()-interval '3 hours',ends_at=now()-interval '1 hour' where id=$1",
    [b.id],
  );
  await review();
  expect(await events()).toHaveLength(1);
});
it("does not issue a recovery or warning for an expired payment reservation", async () => {
  await evidence("rejected");
  const e = (await events())[0];
  await pool.query(
    "update public.bookings set status='awaiting_payment',reserved_until=now()-interval '1 minute' where id=$1",
    [b.id],
  );
  expect(
    await bookingEligibilityContext(pool, e, f.people.requester.id),
  ).toBeNull();
  await evidence("approved");
  expect(await events()).toHaveLength(1);
});
it("keeps future booking-end evidence separate from current-day validity", async () => {
  await pool.query(
    "update public.credentials set expires_at=(clock_timestamp() at time zone 'Europe/Dublin')::date+30 where id=$1",
    [insurance.id],
  );
  await maintainBookingEligibility(b.id);
  expect((await state()).phase).toBe("risk");
  expect((await bookingEligibilityView(pool, b.id))!.at_risk).toBe(true);
});
it("uses approved replacement evidence instead of warning on an old rejected document", async () => {
  const c = await one(
    pool,
    "insert into public.credentials(user_id,kind,label,status,expires_at) values($1,'insurance','Replacement','approved','2036-01-01') returning id",
    [f.people.practitioner.id],
  );
  try {
    await evidence("rejected");
    expect(await events()).toHaveLength(0);
  } finally {
    await pool.query("delete from public.credentials where id=$1", [c.id]);
  }
});
it("keeps suspended and restored-pending profiles at risk", async () => {
  await pool.query(
    "update public.profiles set verification_status='suspended' where id=$1",
    [f.people.practitioner.id],
  );
  await review();
  const e = (await events())[0];
  expect(
    await bookingEligibilityContext(pool, e, f.people.practitioner.id),
  ).toBeNull();
  expect(
    await bookingEligibilityContext(pool, e, f.people.requester.id),
  ).not.toBeNull();
  await pool.query(
    "update public.profiles set verification_status='pending' where id=$1",
    [f.people.practitioner.id],
  );
  await review();
  expect(await events()).toHaveLength(1);
});
it("does not grant independent students or a different profession eligibility", async () => {
  await pool.query(
    "update public.profiles set profession='Student Physiotherapist' where id=$1",
    [f.people.practitioner.id],
  );
  await review();
  expect((await state()).phase).toBe("risk");
  await pool.query(
    "update public.profiles set profession='Sports Therapist' where id=$1",
    [f.people.practitioner.id],
  );
  await review();
  expect((await state()).phase).toBe("risk");
});
it("requires the original audience and current active membership for additional managers", async () => {
  const org = await one(
    pool,
    "insert into public.organisations(name,county) values($1,$2) returning id",
    ["Risk QA " + f.tag, "Dublin"],
  );
  extras.push(org.id);
  await pool.query("update public.jobs set organisation_id=$2 where id=$1", [
    j.id,
    org.id,
  ]);
  const manager = await one(
    pool,
    "select id from public.profiles where email='new@example.test'",
  );
  await pool.query(
    "insert into public.memberships(organisation_id,user_id,role) values($1,$2,'manager')",
    [org.id, manager.id],
  );
  await evidence("rejected");
  const e = (await events())[0];
  expect(await bookingEligibilityContext(pool, e, manager.id)).not.toBeNull();
  await pool.query(
    "update public.memberships set role='finance' where organisation_id=$1 and user_id=$2",
    [org.id, manager.id],
  );
  expect(await bookingEligibilityContext(pool, e, manager.id)).toBeNull();
  expect(
    await bookingEligibilityContext(
      pool,
      { ...e, recipient_ids: [] },
      f.people.admin.id,
    ),
  ).toBeNull();
});
it("denies a former payer and inactive recipients", async () => {
  const other = await one(
    pool,
    "select id from public.profiles where email='new@example.test'",
  );
  await pool.query("update public.bookings set payer_id=$2 where id=$1", [
    b.id,
    other.id,
  ]);
  await evidence("rejected");
  const e = (await events())[0];
  expect(await bookingEligibilityContext(pool, e, other.id)).not.toBeNull();
  await pool.query("update public.bookings set payer_id=$2 where id=$1", [
    b.id,
    f.people.requester.id,
  ]);
  expect(await bookingEligibilityContext(pool, e, other.id)).toBeNull();
  await pool.query(
    "update public.profiles set verification_status='suspended' where id=$1",
    [f.people.requester.id],
  );
  try {
    expect(
      await bookingEligibilityContext(pool, e, f.people.requester.id),
    ).toBeNull();
  } finally {
    await pool.query(
      "update public.profiles set verification_status='verified' where id=$1",
      [f.people.requester.id],
    );
  }
});
it("does not deadlock against a booking-first writer waiting for the practitioner", async () => {
  const tx = await pool.connect(),
    other = await pool.connect();
  await tx.query("begin");
  await other.query("begin");
  try {
    await tx.query("select id from public.profiles where id=$1 for update", [
      f.people.practitioner.id,
    ]);
    await other.query("select id from public.bookings where id=$1 for update", [
      b.id,
    ]);
    await other.query("set local lock_timeout='3s'");
    const waiting = other.query(
      "select id from public.profiles where id=$1 for update",
      [f.people.practitioner.id],
    );
    await tx.query(
      "update public.credentials set status='rejected' where id=$1",
      [insurance.id],
    );
    await review(tx);
    await tx.query("commit");
    await waiting;
    await other.query("commit");
    expect((await events()).length).toBe(1);
  } finally {
    await tx.query("rollback");
    await other.query("rollback");
    tx.release();
    other.release();
  }
});
it("skips busy practitioners and reconciles them after their lock is released", async () => {
  const tx = await pool.connect();
  await tx.query("begin");
  try {
    await tx.query("select id from public.profiles where id=$1 for update", [
      f.people.practitioner.id,
    ]);
    await tx.query(
      "update public.credentials set status='rejected' where id=$1",
      [insurance.id],
    );
    await maintainBookingEligibility(b.id);
    expect((await state()).phase).toBe("clear");
    await tx.query("commit");
  } finally {
    await tx.query("rollback");
    tx.release();
  }
  await maintainBookingEligibility(b.id);
  expect((await state()).phase).toBe("risk");
});
it("protects the state table and booking identity from browser/runtime mutation", async () => {
  expect(
    (
      await one(
        pool,
        "select has_table_privilege('authenticated','private.booking_eligibility_state','select') allowed",
      )
    ).allowed,
  ).toBe(false);
  await expect(
    runtime.query(
      "update private.booking_eligibility_state set booking_id=$2 where booking_id=$1",
      [b.id, randomUUID()],
    ),
  ).rejects.toThrow();
  await expect(
    runtime.query(
      "insert into private.booking_eligibility_state(booking_id) values($1)",
      [randomUUID()],
    ),
  ).rejects.toThrow();
  await transaction(async (db) => {
    await db.query("delete from private.payment_attempts where booking_id=$1", [
      b.id,
    ]);
    await db.query("delete from public.payments where booking_id=$1", [b.id]);
    await db.query("delete from public.bookings where id=$1", [b.id]);
  });
  expect(await state()).toBeUndefined();
});
it("shows only generic current checks through authorized booking APIs", async () => {
  await evidence("rejected");
  const r = await api("/bookings/" + b.id);
  expect(r.status).toBe(200);
  expect(r.data.eligibility.at_risk).toBe(true);
  expect(JSON.stringify(r.data.eligibility)).not.toContain(
    "PRIVATE BOOKING EVIDENCE",
  );
  expect((await api("/bookings/" + b.id, "")).status).toBe(401);
  expect((await api("/bookings/" + b.id, "password")).status).toBe(403);
  await evidence("approved");
  expect((await api("/bookings/" + b.id)).data.eligibility.at_risk).toBe(false);
});
it("emits exact generic local mail to requester, practitioner and MFA admin for risk and recovery", async () => {
  for (const status of ["rejected", "approved"]) {
    await evidence(status);
    const e = (await events()).at(-1);
    for (const role of ["requester", "practitioner", "admin"]) {
      const { delivery } = await waitForNotificationCapture(
        e.id,
        f.people[role].id,
      );
      expect(delivery.href).toBe("/bookings/" + b.id);
      expect(delivery.body).not.toContain("PRIVATE BOOKING EVIDENCE");
      expect(delivery.body).toContain(
        status === "rejected" ? "need attention" : "now pass",
      );
      expect(mobileNotificationRoute(delivery.href)).toBe("/bookings/" + b.id);
    }
  }
});
it("reconciles availability changes and removes an owned block through the real API", async () => {
  const block = await one(
    pool,
    "insert into public.availability_blocks(user_id,starts_at,ends_at,label) values($1,$2,$3,'Private reason') returning id",
    [f.people.practitioner.id, b.starts_at, b.ends_at],
  );
  await maintainBookingEligibility(b.id);
  expect((await state()).phase).toBe("risk");
  expect(
    (await api("/availability/" + block.id + "/remove", "requester", {}))
      .status,
  ).toBe(200);
  expect((await state()).phase).toBe("risk");
  expect(
    (await api("/availability/" + block.id + "/remove", "practitioner", {}))
      .status,
  ).toBe(200);
  expect((await state()).phase).toBe("clear");
  expect((await events()).map((x) => x.event_type)).toEqual([
    "booking.eligibility_at_risk",
    "booking.eligibility_recovered",
  ]);
});

it("suppresses historical unversioned events instead of treating them as current risk", async () => {
  await evidence("rejected");
  const e = (await events())[0];
  expect(
    await bookingEligibilityContext(
      pool,
      { ...e, metadata: {} },
      f.people.requester.id,
    ),
  ).toBeNull();
});
it("invalidates reassigned practitioner notices without claiming recovery for another person", async () => {
  await evidence("rejected");
  const e = (await events())[0];
  const other = await one(
    pool,
    "select id from public.profiles where email='therapist@example.test'",
  );
  await pool.query(
    "update public.bookings set practitioner_id=$2 where id=$1",
    [b.id, other.id],
  );
  expect(
    await bookingEligibilityContext(pool, e, f.people.requester.id),
  ).toBeNull();
  await maintainBookingEligibility(b.id);
  expect(
    (await events()).filter(
      (x) => x.event_type === "booking.eligibility_recovered",
    ),
  ).toHaveLength(0);
});
it("does not resolve a disputed booking when evidence recovers", async () => {
  await pool.query("update public.bookings set status='disputed' where id=$1", [
    b.id,
  ]);
  await evidence("rejected");
  await evidence("approved");
  expect(
    (await one(pool, "select status from public.bookings where id=$1", [b.id]))
      .status,
  ).toBe("disputed");
  const e = (await events()).at(-1),
    c = await bookingEligibilityContext(pool, e, f.people.requester.id);
  expect(c?.body).toContain(
    "does not confirm payment, resolve a dispute or release a payout",
  );
});
it("records the booking transition through the restricted MFA administrator review API", async () => {
  expect(
    (
      await api("/admin/credentials/" + insurance.id, "password", {
        status: "rejected",
        note: "Synthetic local risk review",
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await api("/admin/credentials/" + insurance.id, "admin", {
        status: "rejected",
        note: "Synthetic local risk review",
      })
    ).status,
  ).toBe(200);
  expect((await state()).phase).toBe("risk");
  expect(
    (await events()).filter(
      (x) => x.event_type === "booking.eligibility_at_risk",
    ),
  ).toHaveLength(1);
});
