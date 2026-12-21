import { beforeAll, afterAll, it, expect } from "vitest";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import {
  createRefundFixture,
  paidRefundBooking,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { caseDecisionContext } from "../apps/api/src/case-decisions.ts";
import { canReceive } from "../apps/api/src/events.ts";
import { mobileNotificationRoute } from "../packages/contracts/src/notification-route.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
const runtime = runtimePool();
let f: RefundFixture;
const orgs: string[] = [];
const narrative = "PRIVATE synthetic reporter narrative";
const resolution = "PRIVATE synthetic administrator resolution";
beforeAll(async () => {
  f = await createRefundFixture();
});
afterAll(async () => {
  if (f) await cleanupRefundFixture(f, { organisations: orgs });
  await pool.end();
  await runtime.end();
});
async function api(path: string, role = "admin", body?: any) {
  const r = await fetch("http://127.0.0.1:4100/api/v1" + path, {
    method: body ? "POST" : "GET",
    headers: {
      "content-type": "application/json",
      ...(role === "guest"
        ? {}
        : { Authorization: `Bearer ${f.people[role].token}` }),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, data: await r.json() };
}
async function fixture(category = "cancellation", local = true) {
  const p = await paidRefundBooking(f);
  if (local)
    await pool.query(
      "update public.bookings set payment_provider='local_simulator' where id=$1",
      [p.b.id],
    );
  const r = await api(`/bookings/${p.b.id}/cases`, "requester", {
    category,
    description: narrative,
  });
  expect(r.status).toBe(200);
  return {
    ...p,
    c: await one(pool, "select * from public.cases where booking_id=$1", [
      p.b.id,
    ]),
  };
}
const decide = (p: any, action = "cancel_refund", role = "admin") =>
  api(`/admin/cases/${p.c.id}`, role, {
    action,
    resolution,
    review_version: p.c.review_version,
  });
const decisions = (p: any) =>
  rows(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type in('cancellation.decided','dispute.resolved')",
    [p.b.id],
  );
it.each(["cancel_refund", "resume"])(
  "sends exactly one cancellation outcome for %s with safe captured email to each party",
  async (action) => {
    const p = await fixture();
    const results = await Promise.all([decide(p, action), decide(p, action)]);
    expect(results.map((x) => x.status).sort()).toEqual([200, 409]);
    const [e] = await decisions(p);
    expect(await decisions(p)).toHaveLength(1);
    expect(e.event_type).toBe("cancellation.decided");
    expect(e.metadata).toEqual({
      case_id: p.c.id,
      review_version: p.c.review_version + 1,
    });
    expect(JSON.stringify(e)).not.toContain("PRIVATE");
    const saved = await one(
      pool,
      "select * from private.case_decisions where case_id=$1",
      [p.c.id],
    );
    expect(saved).toMatchObject({
      decision: action,
      category: "cancellation",
      settlement_mode: "local_simulator",
      actor_id: f.people.admin.id,
    });
    for (const role of ["requester", "practitioner"]) {
      const capture = await waitForNotificationCapture(e.id, f.people[role].id);
      expect(capture.delivery.body).toContain(
        action === "resume" ? "not approved" : "was approved",
      );
      expect(capture.delivery.body).toContain("local simulated settlement");
      expect(capture.delivery.body).not.toContain("PRIVATE");
      expect(capture.delivery.href).toBe(`/bookings/${p.b.id}`);
      expect(mobileNotificationRoute(capture.delivery.href)).toBe(
        `/bookings/${p.b.id}`,
      );
      const link = await api(
        `/notifications/${capture.delivery.notification_id}`,
        role,
      );
      expect(link.status).toBe(200);
      expect(link.data.href).toBe(capture.delivery.href);
      const booking = await api(link.data.href, role);
      expect(booking.status).toBe(200);
      expect(
        booking.data.cases.find((c: any) => c.id === p.c.id),
      ).toMatchObject({ status: "resolved", resolution });
      if (role === "practitioner")
        expect(JSON.stringify(booking.data)).not.toContain(narrative);
      const mail = await fetch(
        `http://127.0.0.1:55424/api/v1/message/${capture.captureId}`,
      );
      expect(await mail.text()).not.toContain("PRIVATE");
    }
    const b = await one(
      pool,
      "select status,payment_status from public.bookings where id=$1",
      [p.b.id],
    );
    expect(b.status).toBe(action === "resume" ? "confirmed" : "cancelled");
    expect(await caseDecisionContext(pool, e, f.people.admin.id)).toBeNull();
  },
  30000,
);
it.each(["dispute", "no_show"])(
  "retains dispute resolution for %s without emitting a second cancellation outcome",
  async (category) => {
    const p = await fixture(category);
    expect((await decide(p, "resume")).status).toBe(200);
    const es = await decisions(p);
    expect(es).toHaveLength(1);
    expect(es[0].event_type).toBe("dispute.resolved");
    const ctx = await caseDecisionContext(pool, es[0], f.people.requester.id);
    expect(ctx?.body).toContain("review of your booking is complete");
    expect(ctx?.body).not.toContain("PRIVATE");
  },
);
it.each(["requester", "practitioner", "password", "guest"])(
  "denies %s decisions without changing settlement or case",
  async (role) => {
    const p = await fixture();
    expect((await decide(p, "cancel_refund", role)).status).toBe(
      role === "guest" ? 401 : 403,
    );
    expect(await decisions(p)).toHaveLength(0);
    expect(
      await one(pool, "select * from private.case_decisions where case_id=$1", [
        p.c.id,
      ]),
    ).toBeUndefined();
    expect(
      (
        await one(pool, "select status from public.bookings where id=$1", [
          p.b.id,
        ])
      ).status,
    ).toBe("disputed");
  },
);
it("keeps provider-funded decisions blocked rather than inventing a simulated settlement", async () => {
  const p = await fixture("cancellation", false);
  expect((await decide(p)).status).toBe(409);
  expect(await decisions(p)).toHaveLength(0);
  expect(
    (await one(pool, "select status from public.cases where id=$1", [p.c.id]))
      .status,
  ).toBe("open");
});
it("fences wrong case, booking, event kind and revision and rechecks recipient status", async () => {
  const p = await fixture(),
    other = await fixture();
  await decide(p, "resume");
  const [e] = await decisions(p);
  const uid = f.people.practitioner.id,
    d = {
      ...f.people.practitioner,
      event_id: e.id,
      user_id: uid,
      category: "SERVICE",
    };
  expect(await canReceive(pool, d)).toBe(true);
  for (const changed of [
    { ...e, event_type: "dispute.resolved" },
    { ...e, resource_id: other.b.id },
    {
      ...e,
      metadata: {
        ...e.metadata,
        review_version: e.metadata.review_version + 1,
      },
    },
    { ...e, metadata: { ...e.metadata, case_id: "not-a-uuid" } },
    { ...e, metadata: { ...e.metadata, case_id: other.c.id } },
    { ...e, recipient_ids: [] },
  ])
    expect(await caseDecisionContext(pool, changed, uid)).toBeNull();
  await pool.query(
    "update public.profiles set verification_status='suspended' where id=$1",
    [uid],
  );
  try {
    expect(await canReceive(pool, d)).toBe(false);
  } finally {
    await pool.query(
      "update public.profiles set verification_status='verified' where id=$1",
      [uid],
    );
  }
});
it("revalidates organisational recipients before email or push and has no administrator bypass", async () => {
  const p = await fixture();
  const org = await one(
    pool,
    "insert into public.organisations(name,county) values('Decision QA team','Dublin') returning id",
  );
  orgs.push(org.id);
  await pool.query("update public.jobs set organisation_id=$2 where id=$1", [
    p.j.id,
    org.id,
  ]);
  await pool.query(
    "insert into public.memberships values($1,$2,'owner'),($1,$3,'manager')",
    [org.id, f.people.requester.id, f.people.admin.id],
  );
  await decide(p, "resume");
  const [e] = await decisions(p),
    d = {
      ...f.people.admin,
      event_id: e.id,
      user_id: f.people.admin.id,
      category: "SERVICE",
    };
  expect(await canReceive(pool, d)).toBe(true);
  await pool.query(
    "delete from public.memberships where organisation_id=$1 and user_id=$2",
    [org.id, f.people.admin.id],
  );
  expect(await canReceive(pool, d)).toBe(false);
  expect(await canReceive(pool, d, "push")).toBe(false);
});
it("keeps immutable decision receipts private from browser roles and runtime mutation", async () => {
  const p = await fixture();
  expect((await decide(p)).status).toBe(200);
  expect(
    await one(
      pool,
      "select case_id from private.case_decisions where case_id=$1",
      [p.c.id],
    ),
  ).toBeTruthy();
  expect((await runtime.query("select current_user name")).rows[0].name).toBe(
    "pitchside_api",
  );
  expect(
    (
      await runtime.query(
        "select case_id from private.case_decisions where case_id=$1",
        [p.c.id],
      )
    ).rows,
  ).toHaveLength(1);
  for (const sql of [
    "update private.case_decisions set decision='resume' where case_id=$1",
    "delete from private.case_decisions where case_id=$1",
  ])
    await expect(runtime.query(sql, [p.c.id])).rejects.toMatchObject({
      code: "42501",
    });
  expect(
    await one(
      pool,
      "select has_schema_privilege('authenticated','private','usage') and has_table_privilege('authenticated','private.case_decisions','select') allowed",
    ),
  ).toEqual({ allowed: false });
});
it("denies an administrator revoked while the decision waited for the booking lock", async () => {
  const p = await fixture(),
    lock = await pool.connect();
  let pending: ReturnType<typeof decide> | undefined;
  try {
    await lock.query("begin");
    const pid = (await lock.query("select pg_backend_pid() pid")).rows[0].pid;
    await lock.query("select id from public.bookings where id=$1 for update", [
      p.b.id,
    ]);
    pending = decide(p);
    await expect
      .poll(
        async () =>
          !!(await one(
            pool,
            "select 1 from pg_stat_activity where application_name='pitchside-runtime' and $1=any(pg_blocking_pids(pid)) and query='select * from public.bookings where id=$1 for update'",
            [pid],
          )),
        { timeout: 5000, interval: 30 },
      )
      .toBe(true);
    await pool.query("update public.profiles set is_admin=false where id=$1", [
      f.people.admin.id,
    ]);
    await lock.query("commit");
    expect((await pending).status).toBe(403);
    expect(await decisions(p)).toHaveLength(0);
    expect(
      (await one(pool, "select status from public.cases where id=$1", [p.c.id]))
        .status,
    ).toBe("open");
  } finally {
    await lock.query("rollback");
    lock.release();
    if (pending) await pending;
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      f.people.admin.id,
    ]);
  }
}, 15000);
it("rolls back settlement, resolution and the immutable receipt if the outcome event cannot commit", async () => {
  const p = await fixture();
  const name = "synthetic_decision_" + p.c.id.replaceAll("-", "");
  try {
    await pool.query(
      `alter table private.outbox add constraint ${name} check(not(event_type='cancellation.decided' and resource_id='${p.b.id}'::uuid)) not valid`,
    );
    expect((await decide(p)).status).toBe(500);
    expect(
      await one(
        pool,
        "select status,payment_status from public.bookings where id=$1",
        [p.b.id],
      ),
    ).toMatchObject({ status: "disputed", payment_status: "paid" });
    expect(
      await one(
        pool,
        "select status,review_version from public.cases where id=$1",
        [p.c.id],
      ),
    ).toMatchObject({ status: "open", review_version: p.c.review_version });
    expect(
      await one(pool, "select * from private.case_decisions where case_id=$1", [
        p.c.id,
      ]),
    ).toBeUndefined();
    expect(await decisions(p)).toHaveLength(0);
    expect(
      await rows(
        pool,
        "select id from public.payments where booking_id=$1 and kind='refund'",
        [p.b.id],
      ),
    ).toHaveLength(0);
  } finally {
    await pool.query(
      `alter table private.outbox drop constraint if exists ${name}`,
    );
  }
  expect((await decide(p)).status).toBe(200);
  expect(await decisions(p)).toHaveLength(1);
});
