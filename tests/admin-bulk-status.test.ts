import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  paidRefundBooking,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import {
  accountStatusContext,
  requireCurrentAdministrator,
} from "../apps/api/src/account-status.ts";
import { reviewPractitionerBookings } from "../apps/api/src/booking-eligibility.ts";
import { canReceive } from "../apps/api/src/events.ts";
let f: RefundFixture, b: any;
const operations: string[] = [];
const reason =
  "Private synthetic moderation reason never included in notification";
async function call(path: string, body?: any, who = "admin") {
  const r = await fetch("http://127.0.0.1:4100/api/v1/" + path, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      ...(who ? { Authorization: `Bearer ${f.people[who].token}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, data: await r.json() };
}
function payload(action: string, ids = [f.people.practitioner.id]) {
  const id = randomUUID();
  operations.push(id);
  return { operation_id: id, action, user_ids: ids, reason };
}
const bulk = (body: any, who = "admin") => call("admin/users/bulk", body, who);
const event = (id: string) =>
  one(
    pool,
    "select * from private.outbox where resource_type='account_status_change' and resource_id=$1",
    [id],
  );
beforeAll(async () => {
  await waitForSharedIPBudget({ api: 130, auth: 4, mfa: 3 });
  f = await createRefundFixture();
  await pool.query(
    "update public.profiles set profession='Physiotherapist' where id=$1",
    [f.people.practitioner.id],
  );
  for (const kind of ["qualification", "insurance"])
    await pool.query(
      "insert into public.credentials(user_id,kind,label,status,expires_at) values($1,$2,'Synthetic status evidence','approved','2036-01-01')",
      [f.people.practitioner.id, kind],
    );
  ({ b } = await paidRefundBooking(f));
  await transaction((db) =>
    reviewPractitionerBookings(db, f.people.practitioner.id, f.people.admin.id),
  );
}, 65000);
afterAll(async () => {
  if (f) {
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      f.people.admin.id,
    ]);
    await pool.query(
      "update public.profiles set is_admin=false,account_state='active' where id=$1",
      [f.people.requester.id],
    );
    await cleanupRefundFixture(f, { resources: operations });
  }
  await pool.end();
}, 30000);
it("requires MFA admin, explicit bounded selection and a reason", async () => {
  const body = payload("suspend");
  for (const who of ["", "practitioner", "password"])
    expect((await bulk(body, who)).status).toBe(who ? 403 : 401);
  for (const delta of [
    { reason: "short" },
    { user_ids: [] },
    { user_ids: Array.from({ length: 51 }, () => randomUUID()) },
    { user_ids: [f.people.practitioner.id, f.people.practitioner.id] },
    { badge_id: randomUUID() },
  ])
    expect((await bulk({ ...body, ...delta })).status).toBe(400);
});
it("suspends once on concurrent replay, skips self/admin/missing accounts, and flags affected bookings", async () => {
  await pool.query("update public.profiles set is_admin=true where id=$1", [
    f.people.requester.id,
  ]);
  const missing = randomUUID();
  const body = payload("suspend", [
    f.people.admin.id,
    f.people.requester.id,
    f.people.practitioner.id,
    missing,
  ]);
  try {
    const r = await Promise.all([
      bulk(body),
      bulk({ ...body, user_ids: [...body.user_ids].reverse() }),
    ]);
    expect(r.map((x) => x.status)).toEqual([200, 200]);
    expect(r[0].data).toEqual(r[1].data);
    expect(r[0].data.changed).toBe(1);
    expect(r[0].data.skipped).toBe(3);
    expect(r[0].data.results.map((x: any) => x.outcome).sort()).toEqual(
      [
        "suspended",
        "self_protected",
        "administrator_protected",
        "account_missing",
      ].sort(),
    );
    expect((await bulk({ ...body, action: "restore" })).status).toBe(409);
    expect(
      (
        await one(
          pool,
          "select phase from private.booking_eligibility_state where booking_id=$1",
          [b.id],
        )
      ).phase,
    ).toBe("risk");
    expect(
      await one(
        pool,
        "select status,payment_status from public.bookings where id=$1",
        [b.id],
      ),
    ).toEqual({ status: "confirmed", payment_status: "paid" });
    expect((await call("jobs?mine=1", undefined, "practitioner")).status).toBe(
      403,
    );
    const changed = r[0].data.results.find(
      (x: any) => x.outcome === "suspended",
    );
    const e = await event(changed.id);
    const c = await waitForNotificationCapture(e.id, f.people.practitioner.id);
    expect(c.delivery.href).toBe("/support");
    expect(c.delivery.body).not.toContain(reason);
    expect(
      (
        await one(
          pool,
          "select count(*)::int n from private.account_status_changes where user_id=$1",
          [f.people.practitioner.id],
        )
      ).n,
    ).toBe(1);
  } finally {
    await pool.query("update public.profiles set is_admin=false where id=$1", [
      f.people.requester.id,
    ]);
  }
}, 30000);
it("restores to pending verification, captures the notice and suppresses superseded suspension", async () => {
  const old = await one(
    pool,
    "select o.* from private.outbox o join private.account_status_changes c on c.id=o.resource_id where c.user_id=$1 and c.suspended",
    [f.people.practitioner.id],
  );
  const oldNote = await one(
    pool,
    "select id from public.notifications where event_id=$1 and user_id=$2",
    [old.id, f.people.practitioner.id],
  );
  const r = await bulk(payload("restore"));
  expect(r.status).toBe(200);
  expect(r.data.changed).toBe(1);
  expect(
    (
      await one(
        pool,
        "select verification_status from public.profiles where id=$1",
        [f.people.practitioner.id],
      )
    ).verification_status,
  ).toBe("pending");
  const e = await event(r.data.results[0].id);
  const c = await waitForNotificationCapture(e.id, f.people.practitioner.id);
  expect(c.delivery.body).toContain("credentials");
  expect(c.delivery.body).not.toContain(reason);
  expect(
    await accountStatusContext(pool, old, f.people.practitioner.id),
  ).toBeNull();
  expect(
    await canReceive(pool, {
      event_id: old.id,
      user_id: f.people.practitioner.id,
      email: f.people.practitioner.email,
      account_state: "active",
    }),
  ).toBe(false);
  expect(
    (await call("notifications/" + oldNote.id, undefined, "practitioner"))
      .status,
  ).toBe(404);
  expect(
    (
      await call(
        "notifications/" + c.delivery.notification_id,
        undefined,
        "practitioner",
      )
    ).status,
  ).toBe(200);
  await transaction(async (db) => {
    await db.query("select set_config('request.jwt.claim.sub',$1,true)", [
      f.people.practitioner.id,
    ]);
    expect(
      (
        await one(db, "select public.can_read_notification($1) allowed", [
          oldNote.id,
        ])
      ).allowed,
    ).toBe(false);
  });
  expect(await accountStatusContext(pool, e, f.people.requester.id)).toBeNull();
}, 30000);
it("skips unchanged and closing accounts without extra status events", async () => {
  const count = await one(
    pool,
    "select count(*)::int n from private.account_status_changes where actor_id=$1",
    [f.people.admin.id],
  );
  let r = await bulk(payload("restore"));
  expect(r.data.results[0].outcome).toBe("already_active");
  await pool.query(
    "update public.profiles set account_state='closing' where id=$1",
    [f.people.requester.id],
  );
  try {
    r = await bulk(payload("suspend", [f.people.requester.id]));
    expect(r.data.results[0].outcome).toBe("account_unavailable");
    expect(
      await one(
        pool,
        "select count(*)::int n from private.account_status_changes where actor_id=$1",
        [f.people.admin.id],
      ),
    ).toEqual(count);
  } finally {
    await pool.query(
      "update public.profiles set account_state='active' where id=$1",
      [f.people.requester.id],
    );
  }
});
it("single-account actions share the same receipt/version guard as bulk actions", async () => {
  const r = await call(`admin/users/${f.people.practitioner.id}/status`, {
    suspended: true,
    reason,
  });
  expect(r.status).toBe(200);
  const change = await one(
    pool,
    "select * from private.account_status_changes where user_id=$1 order by revision desc limit 1",
    [f.people.practitioner.id],
  );
  expect(change.revision).toBe(3);
  const unchanged = await bulk(payload("suspend"));
  expect(unchanged.data.results[0].outcome).toBe("already_suspended");
  expect((await bulk(payload("restore"))).data.changed).toBe(1);
});
it("rechecks administrator authority inside the transaction", async () => {
  await pool.query("update public.profiles set is_admin=false where id=$1", [
    f.people.admin.id,
  ]);
  try {
    await expect(
      transaction((db) =>
        requireCurrentAdministrator(db, f.people.admin.id, undefined),
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect((await bulk(payload("suspend"))).status).toBe(403);
  } finally {
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      f.people.admin.id,
    ]);
  }
});
