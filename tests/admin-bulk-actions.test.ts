import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { one, rows, pool } from "../apps/api/src/db.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
let f: RefundFixture, badge: string;
const why = "Synthetic bulk workflow verification";
async function post(path: string, body: any, who = "admin") {
  const r = await fetch("http://127.0.0.1:4100/api/v1/" + path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(who ? { Authorization: `Bearer ${f.people[who].token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return { status: r.status, data: await r.json() };
}
const bulk = (body: any, who = "admin") => post("admin/users/bulk", body, who);
beforeAll(async () => {
  await waitForSharedIPBudget({ api: 100, auth: 4, mfa: 3 });
  f = await createRefundFixture();
  const b = await post("admin/badges", {
    name: "Bulk QA " + f.tag,
    description: "Synthetic badge for bulk workflow validation",
    audience: "practitioner",
  });
  expect(b.status).toBe(201);
  badge = b.data.id;
}, 65000);
afterAll(async () => {
  if (f) {
    if (badge)
      await pool.query("delete from private.marketplace_badges where id=$1", [
        badge,
      ]);
    await cleanupRefundFixture(f, { resources: badge ? [badge] : [] });
  }
  await pool.end();
}, 30000);
it("requires current MFA admin and validates bounded explicit selection", async () => {
  const body = {
    operation_id: randomUUID(),
    action: "flag",
    user_ids: [f.people.practitioner.id],
    severity: "medium",
    reason: why,
  };
  for (const who of ["", "practitioner", "password"])
    expect((await bulk(body, who)).status).toBe(who ? 403 : 401);
  for (const user_ids of [
    [],
    Array(51).fill(f.people.practitioner.id),
    [f.people.practitioner.id, f.people.practitioner.id],
    ["not-a-uuid"],
  ])
    expect((await bulk({ ...body, user_ids })).status).toBe(400);
  expect((await bulk({ ...body, reason: "short" })).status).toBe(400);
  expect((await bulk({ ...body, action: "grant_admin" })).status).toBe(400);
  expect((await bulk({ ...body, unknown: true })).status).toBe(400);
});
it("creates private flags once when concurrent requests retry the same operation", async () => {
  const body = {
    operation_id: randomUUID(),
    action: "flag",
    user_ids: [f.people.practitioner.id, f.people.requester.id],
    severity: "high",
    reason: why,
  };
  const results = await Promise.all([
    bulk(body),
    bulk({ ...body, user_ids: [...body.user_ids].reverse() }),
  ]);
  expect(results.map((r) => r.status)).toEqual([200, 200]);
  expect(results[0].data).toEqual(results[1].data);
  expect(results[0].data.changed).toBe(2);
  const flags = await rows(
    pool,
    "select * from private.moderation_flags where actor_id=$1",
    [f.people.admin.id],
  );
  expect(flags.length).toBe(2);
  expect(flags.every((r) => r.severity === "high")).toBe(true);
  expect(
    (
      await one(
        pool,
        "select count(*)::int n from private.audit where resource_id=$1 and event='admin.bulk_completed'",
        [body.operation_id],
      )
    ).n,
  ).toBe(1);
  expect((await bulk({ ...body, severity: "low" })).status).toBe(409);
  expect(
    (
      await one(
        pool,
        "select count(*)::int n from private.outbox where resource_id=any($1::uuid[])",
        [flags.map((f) => f.id)],
      )
    ).n,
  ).toBe(0);
});
it("awards only matching eligible accounts and produces one exact notification on retry", async () => {
  const missing = randomUUID(),
    body = {
      operation_id: randomUUID(),
      action: "award_badge",
      badge_id: badge,
      user_ids: [f.people.practitioner.id, f.people.requester.id, missing],
      reason: why,
    };
  const r = await bulk(body);
  expect(r.status).toBe(200);
  expect(r.data.changed).toBe(1);
  expect(r.data.skipped).toBe(2);
  expect(r.data.results.find((x: any) => x.user_id === missing).outcome).toBe(
    "account_missing",
  );
  expect(
    r.data.results.find((x: any) => x.user_id === f.people.requester.id)
      .outcome,
  ).toBe("audience_mismatch");
  const awarded = r.data.results.find((x: any) => x.outcome === "awarded");
  const event = await one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='badge.awarded'",
    [awarded.id],
  );
  await waitForNotificationCapture(event.id, f.people.practitioner.id);
  expect((await bulk(body)).data).toEqual(r.data);
  expect(
    (
      await one(
        pool,
        "select count(*)::int n from private.outbox where resource_id=$1 and event_type='badge.awarded'",
        [awarded.id],
      )
    ).n,
  ).toBe(1);
  const again = await bulk({ ...body, operation_id: randomUUID() });
  expect(again.data.changed).toBe(0);
  expect(
    again.data.results.find((x: any) => x.user_id === f.people.practitioner.id)
      .outcome,
  ).toBe("already_awarded");
});
it("revokes awards and preserves the automatic re-award block without duplicate events", async () => {
  const body = {
    operation_id: randomUUID(),
    action: "revoke_badge",
    badge_id: badge,
    user_ids: [f.people.practitioner.id, f.people.requester.id],
    reason: why,
  };
  const r = await bulk(body);
  expect(r.data.changed).toBe(1);
  expect(r.data.skipped).toBe(1);
  const revoked = r.data.results.find((x: any) => x.outcome === "revoked");
  expect(
    (
      await one(
        pool,
        "select blocked_by_admin from private.badge_awards where id=$1",
        [revoked.id],
      )
    ).blocked_by_admin,
  ).toBe(true);
  expect((await bulk(body)).data).toEqual(r.data);
  const e = await one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='badge.revoked'",
    [revoked.id],
  );
  await waitForNotificationCapture(e.id, f.people.practitioner.id);
  const manual = await post(`admin/badges/${badge}/award`, {
    user_id: f.people.practitioner.id,
    reason: why,
  });
  expect(manual.status).toBe(200);
  expect(
    (
      await one(
        pool,
        "select count(*)::int n from private.badge_awards where badge_id=$1 and user_id=$2 and blocked_by_admin",
        [badge, f.people.practitioner.id],
      )
    ).n,
  ).toBe(0);
});
it("rejects unavailable badges atomically and skips unavailable accounts", async () => {
  const body = {
    operation_id: randomUUID(),
    action: "award_badge",
    badge_id: badge,
    user_ids: [f.people.practitioner.id],
    reason: why,
  };
  await pool.query(
    "update private.marketplace_badges set active=false where id=$1",
    [badge],
  );
  expect((await bulk(body)).status).toBe(409);
  expect(
    await one(
      pool,
      "select id from private.admin_bulk_actions where actor_id=$1 and id=$2",
      [f.people.admin.id, body.operation_id],
    ),
  ).toBeUndefined();
  await pool.query(
    "update private.marketplace_badges set active=true where id=$1",
    [badge],
  );
  await pool.query(
    "update public.profiles set verification_status='suspended' where id=$1",
    [f.people.practitioner.id],
  );
  expect((await bulk(body)).data.results[0].outcome).toBe(
    "account_unavailable",
  );
  expect(
    (
      await post(`admin/badges/${badge}/award`, {
        user_id: f.people.practitioner.id,
        reason: why,
      })
    ).status,
  ).toBe(409);
  await pool.query(
    "update public.profiles set verification_status='verified' where id=$1",
    [f.people.practitioner.id],
  );
});
