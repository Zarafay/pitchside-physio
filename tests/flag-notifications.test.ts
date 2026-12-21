import { beforeAll, afterAll, it, expect } from "vitest";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { canReceive, processEvents } from "../apps/api/src/events.ts";
import {
  flagNoticeContext,
  scheduleFlagReminders,
} from "../apps/api/src/flag-notifications.ts";
import { notificationVisibility } from "../apps/api/src/operations-alerts.ts";
import { mobileNotificationRoute } from "@pitchside/contracts/notification-route";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
let f: RefundFixture;
const flagIds: string[] = [];
const privateMarker =
  "Private allegation must stay inside the protected review workspace";
async function api(path: string, body?: any, who = "admin") {
  const r = await fetch("http://127.0.0.1:4100/api/v1/" + path, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${f.people[who].token}`,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, data: await r.json() };
}
async function flag() {
  const r = await api("admin/flags", {
    kind: "user",
    target: f.people.practitioner.id,
    severity: "high",
    reason: privateMarker,
  });
  expect(r.status).toBe(201);
  flagIds.push(r.data.id);
  return r.data;
}
async function plan(
  g: any,
  assigned = f.people.admin.id,
  due: string | null = null,
) {
  const r = await api(`admin/flags/${g.id}/review`, {
    version: g.version,
    assigned_to: assigned,
    due_on: due,
    severity: "high",
    reason: privateMarker,
  });
  expect(r.status, JSON.stringify(r.data)).toBe(200);
  return { ...g, ...r.data };
}
const event = (id: string, type: string) =>
  one(
    pool,
    "select o.* from private.outbox o join private.moderation_flag_notices n on n.id=o.resource_id where n.flag_id=$1 and o.event_type=$2 order by o.created_at desc limit 1",
    [id, `moderation.flag_${type}`],
  );
async function capture(g: any, type: string, user = f.people.admin) {
  const e = await event(g.id, type);
  expect(e).toBeTruthy();
  const c = await waitForNotificationCapture(e.id, user.id);
  expect(c.delivery.body).not.toContain(privateMarker);
  expect(c.delivery.body).not.toContain(f.people.practitioner.full_name);
  expect(c.delivery.href).toBe(`/admin?tab=flags&flag=${g.id}`);
  expect(mobileNotificationRoute(c.delivery.href)).toBe(
    `/admin/flags?flag=${g.id}`,
  );
  return { e, c };
}
beforeAll(async () => {
  await waitForSharedIPBudget({ api: 100, auth: 4, mfa: 3 });
  f = await createRefundFixture();
}, 65000);
afterAll(async () => {
  if (f) {
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      f.people.admin.id,
    ]);
    await pool.query("update public.profiles set is_admin=false where id=$1", [
      f.people.requester.id,
    ]);
    await cleanupRefundFixture(f, { resources: flagIds });
  }
  await pool.end();
}, 30000);
it("captures assignment and review-plan emails, hiding superseded inbox notices", async () => {
  let g = await plan(await flag());
  const first = await capture(g, "assigned");
  expect(
    (await api(`notifications/${first.c.delivery.notification_id}`)).status,
  ).toBe(200);
  g = await plan(g, f.people.admin.id, "2027-01-01");
  await capture(g, "review_updated");
  expect(
    (await api(`notifications/${first.c.delivery.notification_id}`)).status,
  ).toBe(404);
  expect(
    await canReceive(pool, {
      ...first.c.delivery,
      event_id: first.e.id,
      user_id: f.people.admin.id,
      email: f.people.admin.email,
    }),
  ).toBe(false);
  await transaction(async (db) => {
    await db.query("select set_config('request.jwt.claim.sub',$1,true)", [
      f.people.admin.id,
    ]);
    expect(
      (
        await one(db, "select public.can_read_notification($1) allowed", [
          first.c.delivery.notification_id,
        ])
      ).allowed,
    ).toBe(false);
  });
}, 30000);
it("captures reassignment for the old and new admins without exposing subject details", async () => {
  await pool.query("update public.profiles set is_admin=true where id=$1", [
    f.people.requester.id,
  ]);
  let g = await plan(await flag());
  g = await plan(g, f.people.requester.id);
  await capture(g, "unassigned");
  await capture(g, "assigned", f.people.requester);
  const e = await event(g.id, "assigned");
  expect(await flagNoticeContext(pool, e, f.people.practitioner.id)).toBeNull();
  expect(await flagNoticeContext(pool, e, f.people.admin.id)).toBeNull();
}, 30000);
it("queues one overdue email per review version, then suppresses an obsolete deadline", async () => {
  let g = await plan(await flag(), f.people.admin.id, "2026-01-01");
  await Promise.all([
    transaction(scheduleFlagReminders),
    transaction(scheduleFlagReminders),
  ]);
  const first = await capture(g, "overdue");
  await transaction(scheduleFlagReminders);
  expect(
    (
      await one(
        pool,
        "select count(*)::int n from private.moderation_flag_notices where flag_id=$1 and event_type='moderation.flag_overdue'",
        [g.id],
      )
    ).n,
  ).toBe(1);
  g = await plan(g, f.people.admin.id, "2027-01-01");
  expect(await flagNoticeContext(pool, first.e, f.people.admin.id)).toBeNull();
  expect(
    (await api(`notifications/${first.c.delivery.notification_id}`)).status,
  ).toBe(404);
  await transaction(scheduleFlagReminders);
  expect(
    (
      await one(
        pool,
        "select count(*)::int n from private.moderation_flag_notices where flag_id=$1 and event_type='moderation.flag_overdue'",
        [g.id],
      )
    ).n,
  ).toBe(1);
}, 30000);
it("captures resolution once and rejects stale or forged notice envelopes and revoked admin access", async () => {
  const g = await plan(await flag());
  const r = await api(`admin/flags/${g.id}/resolve`, {
    version: g.version,
    reason: privateMarker,
  });
  expect(r.status).toBe(200);
  const done = await capture(g, "resolved");
  expect(
    (
      await api(`admin/flags/${g.id}/resolve`, {
        version: g.version,
        reason: privateMarker,
      })
    ).status,
  ).toBe(409);
  expect(
    (
      await one(
        pool,
        "select count(*)::int n from private.moderation_flag_notices where flag_id=$1 and event_type='moderation.flag_resolved'",
        [g.id],
      )
    ).n,
  ).toBe(1);
  expect(
    await flagNoticeContext(
      pool,
      { ...done.e, event_type: "moderation.flag_assigned" },
      f.people.admin.id,
    ),
  ).toBeNull();
  await pool.query(
    "update private.outbox set metadata='{\"spoofed\":true}' where id=$1",
    [done.e.id],
  );
  expect(await flagNoticeContext(pool, done.e, f.people.admin.id)).toBeNull();
  await pool.query("update private.outbox set metadata='{}' where id=$1", [
    done.e.id,
  ]);
  await pool.query("update public.profiles set is_admin=false where id=$1", [
    f.people.admin.id,
  ]);
  try {
    expect(await flagNoticeContext(pool, done.e, f.people.admin.id)).toBeNull();
    expect(
      await canReceive(pool, {
        ...done.c.delivery,
        event_id: done.e.id,
        user_id: f.people.admin.id,
        email: f.people.admin.email,
      }),
    ).toBe(false);
    expect(
      await one(
        pool,
        `select n.id from public.notifications n where n.event_id=$1 and ${notificationVisibility}`,
        [done.e.id],
      ),
    ).toBeUndefined();
    await transaction(async (db) => {
      await db.query("select set_config('request.jwt.claim.sub',$1,true)", [
        f.people.admin.id,
      ]);
      expect(
        (
          await one(db, "select public.can_read_notification($1) allowed", [
            done.c.delivery.notification_id,
          ])
        ).allowed,
      ).toBe(false);
    });
  } finally {
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      f.people.admin.id,
    ]);
  }
}, 30000);
it("suppresses fanout when the assignee loses access before processing", async () => {
  const g = await plan(await flag());
  const e = await event(g.id, "assigned");
  await pool.query("update public.profiles set is_admin=false where id=$1", [
    f.people.admin.id,
  ]);
  try {
    await processEvents();
    expect(await flagNoticeContext(pool, e, f.people.admin.id)).toBeNull();
    expect(
      await one(
        pool,
        `select n.id from public.notifications n where n.event_id=$1 and ${notificationVisibility}`,
        [e.id],
      ),
    ).toBeUndefined();
  } finally {
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      f.people.admin.id,
    ]);
  }
});
it("processes a bounded overdue batch across more than 50 flags without duplicate reminders", async () => {
  const added = await rows(
    pool,
    "insert into private.moderation_flags(user_id,actor_id,severity,reason,assigned_to,due_on) select $1,$2,'low',$3,$2,'2026-01-01' from generate_series(1,55) returning id",
    [f.people.practitioner.id, f.people.admin.id, privateMarker],
  );
  flagIds.push(...added.map((a) => a.id));
  const first = await transaction(scheduleFlagReminders);
  expect(first.checked).toBeLessThanOrEqual(50);
  await expect
    .poll(
      async () => {
        await transaction(scheduleFlagReminders);
        return (
          await one(
            pool,
            "select count(*)::int n from private.moderation_flag_notices where flag_id=any($1::uuid[]) and event_type='moderation.flag_overdue'",
            [added.map((a) => a.id)],
          )
        ).n;
      },
      { timeout: 10000, interval: 100 },
    )
    .toBe(55);
  expect(mobileNotificationRoute("/admin?tab=flags&flag=bad")).toBe("/profile");
  expect(
    mobileNotificationRoute(
      `/admin?tab=flags&flag=${added[0].id}&redirect=evil`,
    ),
  ).toBe("/profile");
}, 15000);
