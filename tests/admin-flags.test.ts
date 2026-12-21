import { beforeAll, afterAll, it, expect } from "vitest";
import { pool, one } from "../apps/api/src/db.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  paidRefundBooking,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
let f: RefundFixture, flag: any, jobFlag: any;
async function api(path: string, body?: any, who = "admin") {
  const r = await fetch("http://127.0.0.1:4100/api/v1/" + path, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      ...(who ? { Authorization: `Bearer ${f.people[who].token}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return {
    status: r.status,
    data: await r.json(),
    cache: r.headers.get("cache-control"),
  };
}
const queue = (v: Record<string, string> = {}) =>
  api("admin/flags/queue?" + new URLSearchParams({ q: f.tag, ...v }));
const plan = (v: any = {}) => ({
  version: flag.version,
  assigned_to: f.people.admin.id,
  due_on: "2026-01-01",
  severity: "high",
  reason: "Synthetic review plan verification",
  ...v,
});
beforeAll(async () => {
  await waitForSharedIPBudget({ api: 120, auth: 4, mfa: 3 });
  f = await createRefundFixture();
  const b = await paidRefundBooking(f);
  flag = (
    await api("admin/flags", {
      kind: "user",
      target: f.people.practitioner.id,
      severity: "high",
      reason: `Review workflow ${f.tag}`,
    })
  ).data;
  jobFlag = (
    await api("admin/flags", {
      kind: "job",
      target: b.j.id,
      severity: "low",
      reason: `Review workflow ${f.tag}`,
    })
  ).data;
  expect(flag.version).toBe(1);
  await pool.query(
    "insert into private.moderation_flags(user_id,severity,reason,actor_id) select $1,'low',$2||' batch '||i,$3 from generate_series(1,103) i",
    [f.people.requester.id, `Review workflow ${f.tag}`, f.people.admin.id],
  );
}, 65000);
afterAll(async () => {
  if (f) {
    await pool.query("update public.profiles set is_admin=false where id=$1", [
      f.people.requester.id,
    ]);
    await cleanupRefundFixture(f);
  }
  await pool.end();
}, 30000);
it("requires MFA administrator access for queues, assignees, history and decisions", async () => {
  for (const who of ["", "practitioner", "password"]) {
    for (const path of [
      "admin/flags/queue",
      "admin/flags/assignees",
      `admin/flags/${flag.id}/history`,
    ])
      expect((await api(path, undefined, who)).status).toBe(who ? 403 : 401);
    expect(
      (await api(`admin/flags/${flag.id}/review`, plan(), who)).status,
    ).toBe(who ? 403 : 401);
    expect(
      (
        await api(
          `admin/flags/${flag.id}/resolve`,
          { version: 1, reason: "Synthetic review decision" },
          who,
        )
      ).status,
    ).toBe(who ? 403 : 401);
  }
  const r = await queue();
  expect(r.cache).toBe("no-store");
  expect(
    (
      await one(
        pool,
        "select count(*)::int n from private.audit where actor_id=$1 and detail->>'scope'='admin_flags'",
        [f.people.admin.id],
      )
    ).n,
  ).toBeGreaterThan(0);
});
it("paginates past the old 100-record limit without duplicate rows and clamps a disappearing last page", async () => {
  const ids: string[] = [];
  for (let page = 1; page <= 5; page++) {
    const r = await queue({ page: String(page) });
    expect(r.status).toBe(200);
    expect(r.data.total).toBe(105);
    expect(r.data.page_size).toBe(25);
    ids.push(...r.data.items.map((x: any) => x.id));
  }
  expect(new Set(ids).size).toBe(105);
  expect(ids).toHaveLength(105);
  expect((await queue({ page: "100" })).data.page).toBe(5);
  expect(
    (await queue({ severity: "high" })).data.items.map((x: any) => x.id),
  ).toEqual([flag.id]);
  expect((await queue({ q: "%" })).data.total).toBe(0);
  expect((await queue({ flag: jobFlag.id })).data.items[0].job_id).toBe(
    jobFlag.job_id,
  );
});
it("validates review plans and records one winner when two admins edit the same revision", async () => {
  for (const body of [
    plan({ assigned_to: f.people.practitioner.id }),
    plan({ version: 2 }),
  ])
    expect((await api(`admin/flags/${flag.id}/review`, body)).status).toBe(409);
  for (const body of [
    plan({ due_on: "2026-02-30" }),
    plan({ due_on: "0000-01-01" }),
    plan({ severity: "critical" }),
    plan({ reason: "short" }),
    plan({ unknown: true }),
  ])
    expect((await api(`admin/flags/${flag.id}/review`, body)).status).toBe(400);
  const results = await Promise.all([
    api(`admin/flags/${flag.id}/review`, plan()),
    api(`admin/flags/${flag.id}/review`, plan({ severity: "medium" })),
  ]);
  expect(results.map((x) => x.status).sort()).toEqual([200, 409]);
  flag = await one(pool, "select * from private.moderation_flags where id=$1", [
    flag.id,
  ]);
  expect(flag.version).toBe(2);
  expect(
    (await queue({ assignment: "mine", due: "overdue" })).data.items[0],
  ).toMatchObject({
    id: flag.id,
    assigned_to: f.people.admin.id,
    due_on: "2026-01-01",
    overdue: true,
  });
  expect((await queue({ assignment: "unassigned" })).data.total).toBe(104);
  expect(
    (await api(`admin/flags/${flag.id}/history`)).data.filter(
      (h: any) => h.event === "moderation.flag_review_planned",
    ),
  ).toHaveLength(1);
});
it("detects revoked assignees and lets a current admin reassign or clear the plan", async () => {
  await pool.query("update public.profiles set is_admin=true where id=$1", [
    f.people.requester.id,
  ]);
  const r = await api(
    `admin/flags/${flag.id}/review`,
    plan({ assigned_to: f.people.requester.id, due_on: null }),
  );
  expect(r.status).toBe(200);
  flag.version = r.data.version;
  await pool.query("update public.profiles set is_admin=false where id=$1", [
    f.people.requester.id,
  ]);
  const unavailable = await queue({ assignment: "unavailable" });
  expect(unavailable.data.items[0]).toMatchObject({
    id: flag.id,
    assignee_available: false,
  });
  expect(
    (await api("admin/flags/assignees")).data.some(
      (p: any) => p.id === f.people.requester.id,
    ),
  ).toBe(false);
  expect(
    (
      await api(
        `admin/flags/${flag.id}/review`,
        plan({ assigned_to: f.people.requester.id }),
      )
    ).status,
  ).toBe(409);
  const cleared = await api(
    `admin/flags/${flag.id}/review`,
    plan({ assigned_to: null, due_on: null }),
  );
  expect(cleared.status).toBe(200);
  flag.version = cleared.data.version;
  expect(
    (await queue({ assignment: "unassigned", due: "none", flag: flag.id })).data
      .total,
  ).toBe(1);
});
it("resolves only the reviewed revision, preserves private decision history and does not suspend the subject", async () => {
  expect(
    (
      await api(`admin/flags/${flag.id}/resolve`, {
        version: 1,
        reason: "Synthetic stale review decision",
      })
    ).status,
  ).toBe(409);
  expect(
    (
      await api(`admin/flags/${flag.id}/resolve`, {
        version: flag.version,
        reason: "Synthetic final decision after review",
      })
    ).status,
  ).toBe(200);
  expect((await queue({ flag: flag.id })).data.total).toBe(0);
  expect(
    (await queue({ state: "resolved", flag: flag.id })).data.items[0],
  ).toMatchObject({
    resolved_by: f.people.admin.id,
    resolution: "Synthetic final decision after review",
  });
  expect(
    (await queue({ state: "all", due: "overdue", flag: flag.id })).data.total,
  ).toBe(0);
  expect((await api(`admin/flags/${flag.id}/review`, plan())).status).toBe(409);
  const history = await api(`admin/flags/${flag.id}/history`);
  expect(history.cache).toBe("no-store");
  expect(history.data[0].event).toBe("moderation.flag_resolved");
  expect(
    history.data.some((h: any) => h.event === "moderation.flag_created"),
  ).toBe(true);
  expect(
    (
      await one(pool, "select account_state from public.profiles where id=$1", [
        f.people.practitioner.id,
      ])
    ).account_state,
  ).toBe("active");
});
