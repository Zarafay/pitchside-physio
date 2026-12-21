import { beforeAll, afterAll, it, expect } from "vitest";
import { pool, one, rows } from "../apps/api/src/db.ts";
import { evaluateBadgeRules } from "../apps/api/src/badge-rules.ts";
import { badgeNoticeContext } from "../apps/api/src/badge-notifications.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  paidRefundBooking,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
let f: RefundFixture;
const badges: string[] = [];
let badge: any;
let booking: any;
let review: any;
const extraUsers: string[] = [];
const why = "Synthetic local badge rule validation";
async function call(path: string, body?: any, who = "admin") {
  const res = await fetch("http://127.0.0.1:4100/api/v1/" + path, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      ...(who ? { Authorization: `Bearer ${f.people[who].token}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, data: await res.json() };
}
async function definition() {
  return (await one(
    pool,
    "select * from private.marketplace_badges where id=$1",
    [badge.id],
  ))!;
}
async function rules(r: any[], automatic = true) {
  const current = await definition();
  return call(`admin/badges/${badge.id}/rules`, {
    revision: current.rule_revision,
    automatic,
    rules: r,
    reason: why,
  });
}
async function run() {
  await pool.query(
    "update private.marketplace_badges set next_evaluation_at=now(),evaluation_cursor=null,evaluation_started_at=null,evaluation_completed_at=null where id=$1",
    [badge.id],
  );
  await Promise.all([evaluateBadgeRules(), evaluateBadgeRules()]);
  await expect
    .poll(
      async () => {
        await evaluateBadgeRules();
        return Boolean((await definition()).evaluation_completed_at);
      },
      { timeout: 10000 },
    )
    .toBe(true);
}
async function award() {
  return one(
    pool,
    "select * from private.badge_awards where badge_id=$1 and user_id=$2 and revoked_at is null",
    [badge.id, f.people.practitioner.id],
  );
}
beforeAll(async () => {
  await waitForSharedIPBudget({ api: 100, auth: 4, mfa: 3 });
  f = await createRefundFixture();
  const created = await call("admin/badges", {
    name: `Rule QA ${f.tag}`,
    description: "Synthetic recognition achievement",
    audience: "practitioner",
  });
  expect(created.status).toBe(201);
  badge = created.data;
  badges.push(badge.id);
  booking = (await paidRefundBooking(f)).b;
  await pool.query(
    "update public.bookings set status='completed' where id=$1",
    [booking.id],
  );
  review = await one(
    pool,
    "insert into public.reviews(booking_id,author_id,practitioner_id,rating,body,status) values($1,$2,$3,5,'Synthetic public review','published') returning *",
    [booking.id, f.people.requester.id, f.people.practitioner.id],
  );
}, 65000);
afterAll(async () => {
  if (f) {
    await pool.query("delete from public.reviews where practitioner_id=$1", [
      f.people.practitioner.id,
    ]);
    await pool.query(
      "delete from private.marketplace_badges where id=any($1::uuid[])",
      [badges],
    );
    await pool.query("delete from public.profiles where id=any($1::uuid[])", [
      extraUsers,
    ]);
    await pool.query("delete from auth.users where id=any($1::uuid[])", [
      extraUsers,
    ]);
    await cleanupRefundFixture(f, { resources: badges });
  }
  await pool.end();
}, 30000);
it("requires MFA admin and rejects invalid or stale rule configurations", async () => {
  for (const who of ["", "practitioner", "password"])
    for (const action of ["rules", "evaluate"])
      expect(
        (await call(`admin/badges/${badge.id}/${action}`, {}, who)).status,
      ).toBe(who ? 403 : 401);
  for (const list of [
    [],
    [{ metric: "arbitrary_sql", minimum: 1 }],
    [{ metric: "average_rating", minimum: 4 }],
    [{ metric: "review_count", minimum: 0 }],
    [
      { metric: "review_count", minimum: 1 },
      { metric: "review_count", minimum: 2 },
    ],
  ])
    expect((await rules(list)).status).toBe(400);
  expect(
    (
      await call(`admin/badges/${badge.id}/rules`, {
        revision: 999,
        automatic: false,
        rules: [],
        reason: why,
      })
    ).status,
  ).toBe(409);
  const other = await call("admin/badges", {
    name: `Organiser QA ${f.tag}`,
    description: "Synthetic organiser achievement",
    audience: "organiser",
  });
  badges.push(other.data.id);
  expect(
    (
      await call(`admin/badges/${other.data.id}/rules`, {
        revision: 0,
        automatic: true,
        rules: [{ metric: "review_count", minimum: 1 }],
        reason: why,
      })
    ).status,
  ).toBe(400);
});
it("awards from completed bookings and published ratings, once under concurrent runs, with captured email", async () => {
  expect(
    (
      await rules([
        { metric: "completed_bookings", minimum: 1 },
        { metric: "review_count", minimum: 1 },
        { metric: "average_rating", minimum: 5 },
      ])
    ).status,
  ).toBe(200);
  await run();
  const a = await award();
  expect(a.source).toBe("automatic");
  expect(a.rule_revision).toBe(1);
  const event = await one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='badge.awarded'",
    [a.id],
  );
  expect(event.recipient_ids).toEqual([f.people.practitioner.id]);
  const capture = await waitForNotificationCapture(
    event.id,
    f.people.practitioner.id,
  );
  expect(capture.delivery.href).toBe("/profile");
  expect(capture.delivery.body).toContain(badge.name);
  await run();
  expect(
    (
      await rows(
        pool,
        "select id from private.badge_awards where badge_id=$1 and user_id=$2",
        [badge.id, f.people.practitioner.id],
      )
    ).length,
  ).toBe(1);
  expect(
    await badgeNoticeContext(pool, event, f.people.requester.id),
  ).toBeNull();
  expect(
    (await call("me/badges", undefined, "practitioner")).data.some(
      (b: any) => b.name === badge.name,
    ),
  ).toBe(true);
});
it("removes an automatic badge when a review is hidden and suppresses stale award delivery", async () => {
  const a = await award(),
    event = await one(
      pool,
      "select * from private.outbox where resource_id=$1 and event_type='badge.awarded'",
      [a.id],
    );
  await pool.query("update public.reviews set status='hidden' where id=$1", [
    review.id,
  ]);
  await run();
  expect(await award()).toBeUndefined();
  expect(
    await badgeNoticeContext(pool, event, f.people.practitioner.id),
  ).toBeNull();
  const revoked = await one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='badge.revoked'",
    [a.id],
  );
  expect(
    (await waitForNotificationCapture(revoked.id, f.people.practitioner.id))
      .delivery.body,
  ).toContain("no longer active");
  await pool.query("update public.reviews set status='published' where id=$1", [
    review.id,
  ]);
  await run();
  expect(await award()).toBeTruthy();
  expect(
    await badgeNoticeContext(pool, revoked, f.people.practitioner.id),
  ).toBeNull();
});
it("withdraws automatic recognition while an account is suspended", async () => {
  await pool.query(
    "update public.profiles set verification_status='suspended' where id=$1",
    [f.people.practitioner.id],
  );
  await run();
  expect(await award()).toBeUndefined();
  await pool.query(
    "update public.profiles set verification_status='verified' where id=$1",
    [f.people.practitioner.id],
  );
  await run();
  expect(await award()).toBeTruthy();
});

it("honours staff revocations across future runs and permits an explicit manual override", async () => {
  const a = await award();
  expect(
    (
      await call(`admin/badge-awards/${a.id}/revoke`, {
        reason: "Staff decision must not be undone automatically",
      })
    ).status,
  ).toBe(200);
  await run();
  expect(await award()).toBeUndefined();
  expect(
    (
      await one(
        pool,
        "select blocked_by_admin from private.badge_awards where id=$1",
        [a.id],
      )
    ).blocked_by_admin,
  ).toBe(true);
  expect(
    (
      await call(`admin/badges/${badge.id}/award`, {
        user_id: f.people.practitioner.id,
        reason: why,
      })
    ).status,
  ).toBe(200);
  expect((await award()).source).toBe("manual");
  await pool.query("update public.reviews set status='hidden' where id=$1", [
    review.id,
  ]);
  await run();
  expect((await award()).source).toBe("manual");
});
it("queues evaluation through the API, exposes counts and stops when disabled", async () => {
  expect(
    (await call(`admin/badges/${badge.id}/evaluate`, { reason: why })).status,
  ).toBe(202);
  await evaluateBadgeRules();
  const data = (await call("admin/badges")).data.badges.find(
    (b: any) => b.id === badge.id,
  );
  expect(data.evaluated_count).toBeGreaterThan(0);
  expect(data.evaluation_completed_at).toBeTruthy();
  expect(
    (await rules([{ metric: "completed_bookings", minimum: 1 }], false)).status,
  ).toBe(200);
  expect(
    (await call(`admin/badges/${badge.id}/evaluate`, { reason: why })).status,
  ).toBe(409);
  await evaluateBadgeRules();
  expect((await definition()).evaluation_completed_at).toBeNull();
});

it("resumes a bounded evaluation across more than 50 accounts without skipping records", async () => {
  const added = await rows(
    pool,
    `insert into auth.users(id,email) select gen_random_uuid(),$1||'-page-'||n||'@example.test' from generate_series(1,51) n returning id,email`,
    [f.tag],
  );
  extraUsers.push(...added.map((r) => r.id));
  for (const person of added)
    await pool.query(
      "insert into public.profiles(id,email,full_name,is_practitioner) values($1,$2,'Synthetic pagination account',true)",
      [person.id, person.email],
    );
  const total = Number(
    (await one(pool, "select count(*) count from public.profiles")).count,
  );
  expect(
    (await rules([{ metric: "completed_bookings", minimum: 100000 }])).status,
  ).toBe(200);
  const first = await evaluateBadgeRules();
  expect(first.checked).toBeLessThanOrEqual(50);
  await expect
    .poll(
      async () => {
        await evaluateBadgeRules();
        return Boolean((await definition()).evaluation_completed_at);
      },
      { timeout: 10000 },
    )
    .toBe(true);
  const done = await definition();
  expect(done.evaluated_count).toBe(total);
  expect(done.evaluation_cursor).toBeNull();
  expect(done.awarded_count).toBe(0);
  await rules([{ metric: "completed_bookings", minimum: 100000 }], false);
});
