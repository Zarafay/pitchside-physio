import { afterAll, describe, expect, it, vi } from "vitest";
import { pool, one, rows, type DB } from "../apps/api/src/db.ts";
import { scheduleBookingNotifications } from "../apps/api/src/scheduler.ts";
import { scheduledBookingContext } from "../apps/api/src/booking-notifications.ts";
import { deliverClaimedEmail } from "../apps/api/src/events.ts";
import { randomUUID } from "node:crypto";

const committed: string[] = [];
async function fixture(db: DB) {
  const requester = (await one(
    db,
    "select id from public.profiles where email='club@example.test'",
  ))!.id;
  const practitioner = (await one(
    db,
    "select id from public.profiles where email='physio@example.test'",
  ))!.id;
  const admin = (await one(
    db,
    "select id from public.profiles where is_admin order by created_at limit 1",
  ))!.id;
  const job = await one(
    db,
    `insert into public.jobs(owner_id,payer_id,title,sport,county,venue,starts_at,ends_at,arrival_at,status,duties,equipment,contact_name,contact_phone)
    values($1,$1,'Synthetic reminder fixture','Rugby','Dublin','Local QA Ground',now()+interval '20 hours',now()+interval '22 hours',now()+interval '19 hours','filled',array['First aid <check>'],'Bring the agreed equipment','Private fixture contact','private fixture phone') returning id`,
    [requester],
  );
  const quote = await one(
    db,
    "insert into public.quotes(job_id,practitioner_id,amount,anonymous_label,status,job_version) values($1,$2,16000,'Practitioner QA','accepted',1) returning id",
    [job!.id, practitioner],
  );
  const booking = await one(
    db,
    `insert into public.bookings(job_id,quote_id,requester_id,practitioner_id,payer_id,status,payment_status,fee,starts_at,ends_at)
    select $1,$2,$3,$4,$3,'confirmed','paid',16000,arrival_at,ends_at from public.jobs where id=$1 returning id`,
    [job!.id, quote!.id, requester, practitioner],
  );
  return { id: booking!.id, job: job!.id, requester, practitioner, admin };
}
async function withFixture(
  fn: (db: DB, f: Awaited<ReturnType<typeof fixture>>) => Promise<void>,
  commit = false,
) {
  const db = await pool.connect();
  await db.query("begin");
  try {
    const f = await fixture(db);
    await fn(db, f);
    if (commit) {
      await db.query("commit");
      committed.push(f.job);
    }
  } finally {
    await db.query("rollback");
    db.release();
  }
}
async function times(db: DB, f: any, arrival: number, end: number) {
  await db.query(
    "update public.jobs set arrival_at=now()+($2*interval '1 hour'),starts_at=now()+(($2+0.5)*interval '1 hour'),ends_at=now()+($3*interval '1 hour') where id=$1",
    [f.job, arrival, end],
  );
  await db.query(
    "update public.bookings b set starts_at=j.arrival_at,ends_at=j.ends_at from public.jobs j where b.id=$1 and j.id=b.job_id",
    [f.id],
  );
}
async function events(db: DB, id: string) {
  return rows(
    db,
    "select * from private.outbox where resource_id=$1 order by created_at,id",
    [id],
  );
}

afterAll(async () => {
  for (const job of committed) {
    const db = await pool.connect();
    await db.query("begin");
    try {
      const bs = (
        await rows(db, "select id from public.bookings where job_id=$1", [job])
      ).map((b) => b.id);
      const es = (
        await rows(
          db,
          "select id from private.outbox where resource_id=any($1::uuid[]) for update",
          [bs],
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
      await db.query("delete from private.outbox where id=any($1::uuid[])", [
        es,
      ]);
      for (const id of bs)
        await db.query(
          "delete from private.schedule_receipts where key like $1",
          [`%:${id}:%`],
        );
      await db.query("delete from public.bookings where job_id=$1", [job]);
      await db.query("delete from public.quotes where job_id=$1", [job]);
      await db.query("delete from public.jobs where id=$1", [job]);
      await db.query("commit");
    } finally {
      await db.query("rollback");
      db.release();
    }
  }
  await pool.end();
});

describe("Versioned booking reminder lifecycle", () => {
  it("uses arrival time for both windows and records each once with requester/practitioner recipients", async () =>
    withFixture(async (db, f) => {
      await scheduleBookingNotifications(db, f.id);
      await scheduleBookingNotifications(db, f.id);
      let es = await events(db, f.id);
      expect(es).toHaveLength(1);
      expect(es[0].metadata.reminder_hours).toBe(24);
      expect(es[0].recipient_ids.sort()).toEqual(
        [f.requester, f.practitioner].sort(),
      );
      await times(db, f, 1.8, 4.3); // Start remains more than two hours away; arrival drives this reminder.
      await scheduleBookingNotifications(db, f.id);
      await scheduleBookingNotifications(db, f.id);
      es = await events(db, f.id);
      expect(es).toHaveLength(2);
      expect(
        es.map((e) => e.metadata.reminder_hours).sort((a, b) => a - b),
      ).toEqual([2, 24]);
    }));
  it("skips missed windows on late startup and preserves old 24-hour receipts", async () =>
    withFixture(async (db, f) => {
      await db.query("insert into private.schedule_receipts(key) values($1)", [
        `booking.reminder:${f.id}:1`,
      ]);
      await scheduleBookingNotifications(db, f.id);
      expect(await events(db, f.id)).toHaveLength(0);
      await times(db, f, 1, 3.5);
      await scheduleBookingNotifications(db, f.id);
      expect(
        (await events(db, f.id)).map((e) => e.metadata.reminder_hours),
      ).toEqual([2]);
      await db.query(
        "update public.bookings set schedule_version=2 where id=$1",
        [f.id],
      );
      await times(db, f, 18, 21);
      await scheduleBookingNotifications(db, f.id);
      expect(
        (await events(db, f.id)).map((e) => e.metadata.schedule_version).sort(),
      ).toEqual([1, 2]);
    }));
  it("requests only the completer, follows up, then queues admin review without paying or declaring a dispute", async () =>
    withFixture(async (db, f) => {
      for (const age of [1, 25, 73]) {
        await times(db, f, -age - 3, -age);
        await scheduleBookingNotifications(db, f.id);
        await scheduleBookingNotifications(db, f.id);
      }
      const es = await events(db, f.id);
      expect(es).toHaveLength(3);
      for (const type of [
        "booking.completion_requested",
        "booking.completion_reminder",
      ])
        expect(es.find((e) => e.event_type === type).recipient_ids).toEqual([
          f.requester,
        ]);
      expect(
        es.find((e) => e.event_type === "booking.nonresponse_escalated")
          .recipient_ids,
      ).toEqual(expect.arrayContaining([f.requester, f.practitioner, f.admin]));
      expect(
        await one(
          db,
          "select status,payout_status,payment_status from public.bookings where id=$1",
          [f.id],
        ),
      ).toEqual({
        status: "awaiting_completion",
        payout_status: "not_eligible",
        payment_status: "paid",
      });
      expect(
        await rows(db, "select id from public.payments where booking_id=$1", [
          f.id,
        ]),
      ).toHaveLength(0);
      expect(
        await rows(db, "select id from public.cases where booking_id=$1", [
          f.id,
        ]),
      ).toHaveLength(0);
    }));
  it("escalates only the current overdue phase after downtime, without a burst of earlier prompts", async () =>
    withFixture(async (db, f) => {
      await times(db, f, -80, -77);
      await scheduleBookingNotifications(db, f.id);
      expect((await events(db, f.id)).map((e) => e.event_type)).toEqual([
        "booking.nonresponse_escalated",
      ]);
    }));
  it("projects date/arrival/venue/instructions without contact data and invalidates superseded windows or schedules", async () =>
    withFixture(async (db, f) => {
      await scheduleBookingNotifications(db, f.id);
      const e = (await events(db, f.id))[0];
      const context = await scheduledBookingContext(db, e, f.practitioner);
      expect(context!.body).toContain("Venue: Local QA Ground, Dublin");
      expect(context!.body).toContain("Arrival:");
      const arrivalLine = context!.body
        .split("\n")
        .find((line) => line.startsWith("Arrival:"))!
        .slice(9);
      const fixtureLine = context!.body
        .split("\n")
        .find((line) => line.startsWith("Fixture:"))!
        .slice(9)
        .split(" – ")[0];
      expect(fixtureLine).not.toBe(arrivalLine);
      expect(context!.body).toContain("All times Europe/Dublin");
      expect(context!.body).toContain("Duties: First aid <check>");
      expect(context!.body).toContain("Equipment: Bring the agreed equipment");
      expect(context!.body).not.toContain("Private fixture contact");
      expect(context!.body).not.toContain("private fixture phone");
      expect(await scheduledBookingContext(db, e, f.admin)).toBeNull();
      await times(db, f, 1, 3);
      expect(await scheduledBookingContext(db, e, f.requester)).toBeNull();
      await times(db, f, 19, 22);
      await db.query(
        "update public.bookings set schedule_version=2 where id=$1",
        [f.id],
      );
      expect(await scheduledBookingContext(db, e, f.requester)).toBeNull();
    }));
  it("suppresses reminders after arrival and completion prompts after confirmation, dispute, refund or open case", async () =>
    withFixture(async (db, f) => {
      await times(db, f, -0.1, 2);
      await scheduleBookingNotifications(db, f.id);
      expect(await events(db, f.id)).toHaveLength(0);
      await times(db, f, -4, -1);
      await scheduleBookingNotifications(db, f.id);
      const e = (await events(db, f.id))[0];
      expect(await scheduledBookingContext(db, e, f.practitioner)).toBeNull();
      expect(await scheduledBookingContext(db, e, f.requester)).not.toBeNull();
      for (const status of ["completed", "cancelled", "disputed"]) {
        await db.query("update public.bookings set status=$2 where id=$1", [
          f.id,
          status,
        ]);
        expect(await scheduledBookingContext(db, e, f.requester)).toBeNull();
        await scheduleBookingNotifications(db, f.id);
      }
      await db.query(
        "update public.bookings set status='awaiting_completion',payment_status='refunded' where id=$1",
        [f.id],
      );
      expect(await scheduledBookingContext(db, e, f.requester)).toBeNull();
      await db.query(
        "update public.bookings set payment_status='paid' where id=$1",
        [f.id],
      );
      await db.query(
        "insert into public.cases(booking_id,reporter_id,category,description) values($1,$2,'dispute','Synthetic open review case')",
        [f.id, f.requester],
      );
      expect(await scheduledBookingContext(db, e, f.requester)).toBeNull();
      expect(await events(db, f.id)).toHaveLength(1);
    }));
  it("rechecks schedule validity at SMTP dispatch even after a notification and claim exist", async () => {
    let claim: any;
    await withFixture(async (db, f) => {
      await scheduleBookingNotifications(db, f.id);
      const e = (await events(db, f.id))[0];
      await db.query(
        "update private.outbox set processed_at=now() where id=$1",
        [e.id],
      );
      const context = await scheduledBookingContext(db, e, f.requester);
      const n = await one(
        db,
        "insert into public.notifications(event_id,user_id,title,body,href,category) values($1,$2,'Synthetic reminder',$3,$4,'REMINDER') returning id",
        [e.id, f.requester, context!.body, `/bookings/${f.id}`],
      );
      claim = await one(
        db,
        "insert into private.deliveries(notification_id,user_id,channel,status,attempts,claim_token,claimed_at,lease_expires_at) values($1,$2,'email','sending',1,$3,now(),now()+interval '60 seconds') returning id,attempts,claim_token",
        [n!.id, f.requester, randomUUID()],
      );
      await db.query(
        "update public.bookings set schedule_version=2 where id=$1",
        [f.id],
      );
    }, true);
    const send = vi.fn(async () => ({ messageId: "must-not-send" }));
    await deliverClaimedEmail(claim, send);
    expect(send).not.toHaveBeenCalled();
    expect(
      (await one(pool, "select status from private.deliveries where id=$1", [
        claim.id,
      ]))!.status,
    ).toBe("suppressed");
  });
});
