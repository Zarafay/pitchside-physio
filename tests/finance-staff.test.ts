import { localDemoPassword } from "../scripts/lib/local-demo.ts";
import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { createAuthClient } from "../apps/api/src/auth.ts";
import {
  createRefundFixture,
  paidRefundBooking,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { verifyFixtureTotp } from "./helpers/totp.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
import { inventoryAdminRoutes } from "../scripts/admin-route-inventory.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { canReceive } from "../apps/api/src/events.ts";
import {
  claimRefund,
  dispatchRefunds,
} from "../apps/api/src/payments/refund-requests.ts";
import { financeAuthority } from "../apps/api/src/finance-access.ts";
import { mobileNotificationRoute } from "../packages/contracts/src/notification-route.ts";
import { isMobileDestination } from "../packages/contracts/src/navigation.ts";
let f: RefundFixture;
const runtime = runtimePool();
async function call(
  path: string,
  who = "practitioner",
  body?: any,
  method = body ? "POST" : "GET",
) {
  const r = await fetch("http://127.0.0.1:4100/api" + path, {
    method,
    headers: {
      authorization: "Bearer " + f.people[who].token,
      "content-type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = r.headers.get("content-type")?.includes("text/csv")
    ? await r.text()
    : await r.json();
  return { status: r.status, data, cache: r.headers.get("cache-control") };
}
async function grant(permissions: string[]) {
  const path = "/v1/admin/staff/" + f.people.practitioner.id,
    current = (await call(path, "admin")).data;
  if (
    JSON.stringify([...permissions].sort()) ===
    JSON.stringify(current.permissions)
  )
    return;
  const r = await call(path, "admin", {
    expected_revision: current.revision,
    permissions,
    reason: permissions.length ? "role_change" : "access_removed",
  });
  expect(r.status, JSON.stringify(r.data)).toBe(200);
}
async function direct(eventId: string, who = "practitioner") {
  const r = await fetch(
    process.env.SUPABASE_URL +
      "/rest/v1/notifications?event_id=eq." +
      eventId +
      "&select=id",
    {
      headers: {
        apikey: process.env.SUPABASE_ANON_KEY!,
        authorization: "Bearer " + f.people[who].token,
      },
    },
  );
  expect(r.status).toBe(200);
  return r.json();
}
const instruction = () => ({
  request_id: randomUUID(),
  amount: 5000,
  expected_remaining: 17500,
  reason: "Synthetic finance staff refund review.",
});
beforeAll(() => waitForSharedIPBudget({ api: 100, auth: 6, mfa: 6 }), 65000);
beforeAll(async () => {
  f = await createRefundFixture();
  const client = createAuthClient(),
    login = await client.auth.signInWithPassword({
      email: f.people.practitioner.email,
      password: localDemoPassword(),
    });
  f.people.aal1 = {
    ...f.people.practitioner,
    token: login.data.session!.access_token,
  };
  const factor = await client.auth.mfa.enroll({
    factorType: "totp",
    friendlyName: "Finance staff QA",
  });
  expect(factor.error).toBeNull();
  f.people.practitioner.token = (
    await verifyFixtureTotp(
      client.auth.mfa,
      factor.data!.id,
      factor.data!.totp.secret,
    )
  ).access_token;
});
afterAll(async () => {
  if (f) {
    await pool.query(
      "delete from private.provider_disputes where case_id in(select id from public.cases where booking_id=any($1::uuid[]))",
      [f.bookings],
    );
    const changes = await rows(
      pool,
      "select id from private.staff_access_changes where user_id=$1",
      [f.people.practitioner.id],
    );
    await pool.query(
      "delete from private.staff_access_changes where user_id=$1",
      [f.people.practitioner.id],
    );
    await pool.query("delete from private.staff_access where user_id=$1", [
      f.people.practitioner.id,
    ]);
    await cleanupRefundFixture(f, { resources: changes.map((x) => x.id) });
  }
  await runtime.end();
  await pool.end();
});
// Preserve the real shared-IP limit: its reset can take up to 61 seconds.
it("requires MFA, preserves department combinations and denies all unrelated administrator routes", async () => {
  await grant(["finance", "verification", "support"]);
  expect((await call("/v1/me")).data).toMatchObject({
    is_admin: false,
    staff_permissions: ["finance", "support", "verification"],
  });
  await grant(["finance"]);
  expect((await call("/v1/admin/finance/summary", "aal1")).status).toBe(403);
  expect((await call("/v1/admin/finance/summary")).status).toBe(200);
  const allowed = new Set([
    "POST /api/v1/admin/advert-payments/:id/refund-instructions/:instruction/execute",
    "POST /api/v1/admin/advert-payments/:id/refund-instructions/:instruction/recover-event",
    "POST /api/v1/admin/advert-payments/:id/refund-instructions/:instruction/resolve-review",
    "GET /api/v1/admin/advert-refund-recovery",
    "POST /api/v1/admin/advert-refund-recovery/:id/retry",
    "POST /api/v1/admin/advert-payments/:id/reconcile-creation",
    "POST /api/v1/admin/advert-payments/:id/resolve-review",
    "POST /api/v1/admin/advert-payments/:id/refund-instructions",
    "POST /api/v1/admin/advert-payments/:id/refund-instructions/:instruction/cancel",
    "GET /api/v1/admin/advert-recovery",
    "POST /api/v1/admin/advert-recovery/:id/retry",
    "POST /api/v1/admin/advert-payments/:id/recover-event",
    "GET /api/v1/admin/advert-payments",
    "GET /api/v1/admin/advert-events",
    "POST /api/v1/admin/bank-payout-scans/:id/retry",
    "POST /api/v1/admin/bank-payouts/:id/retry",
    "GET /api/v1/admin/bookings",
    "GET /api/v1/admin/bookings/:id/payment-cancellation",
    "POST /api/v1/admin/bookings/:id/payout",
    "GET /api/v1/admin/bookings/:id/refund-requests",
    "POST /api/v1/admin/bookings/:id/refund-requests",
    "POST /api/v1/admin/bookings/:id/transfer",
    "GET /api/v1/admin/cases/:id/provider-balances",
    "POST /api/v1/admin/connect-accounts/:id",
    "GET /api/v1/admin/connect-accounts/:id/history",
    "GET /api/v1/admin/finance/disputes",
    "GET /api/v1/admin/finance/export",
    "GET /api/v1/admin/finance/summary",
    "POST /api/v1/admin/payment-cancellations/:id/retry",
    "GET /api/v1/admin/provider-recovery",
    "POST /api/v1/admin/provider-recovery/:id/retry",
    "GET /api/v1/admin/queues/:queue",
    "POST /api/v1/admin/refund-requests/:id/retry",
    "POST /api/v1/admin/transfers/:id",
  ]);
  const routes = inventoryAdminRoutes().filter(
    (x) => !allowed.has(x.method + " " + x.path),
  );
  expect(routes.length).toBeGreaterThanOrEqual(35);
  await waitForSharedIPBudget({ api: routes.length + 15, auth: 0, mfa: 0 });
  for (const route of routes) {
    const path = route.path
      .replace(/^\/api/, "")
      .replace(/:([A-Za-z_]+)/g, randomUUID());
    expect(
      (
        await call(
          path,
          "practitioner",
          route.method === "GET" ? undefined : {},
          route.method,
        )
      ).status,
      route.method + " " + route.path,
    ).toBe(403);
  }
  for (const queue of [
    "cases",
    "credentials",
    "audit",
    "deliveries",
    "incidents",
    "contacts",
    "outbox",
    "messages",
    "completion_reviews",
  ])
    expect((await call("/v1/admin/queues/" + queue)).status, queue).toBe(403);
}, 70000);
it("reads financial queues, exact booking searches and CSV with minimal protected-read receipts", async () => {
  await grant(["finance"]);
  const b = await paidRefundBooking(f);
  for (const queue of [
    "payments",
    "payouts",
    "provider_events",
    "connect_accounts",
    "transfers",
    "bank_payouts",
    "bank_payout_scans",
  ]) {
    const r = await call("/v1/admin/queues/" + queue + "?filter=all");
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.cache).toBe("no-store");
  }
  const bookings = await call("/v1/admin/bookings?q=" + b.b.id);
  expect(bookings.data.items.map((x: any) => x.id)).toEqual([b.b.id]);
  const summary = await call("/v1/admin/finance/summary");
  expect(summary.status).toBe(200);
  expect(summary.data).not.toHaveProperty("counts");
  const ledger = await call("/v1/admin/finance/export");
  expect(ledger.status).toBe(200);
  expect(ledger.cache).toBe("no-store");
  expect(ledger.data).toContain("amount_minor");
  const receipts = await rows(
    pool,
    "select detail from private.audit where actor_id=$1 and event='staff.protected_read'",
    [f.people.practitioner.id],
  );
  expect(receipts.some((x) => x.detail.scope === "finance_ledger")).toBe(true);
  expect(
    receipts.every(
      (x) =>
        Object.keys(x.detail).sort().join(",") === "outcome,permission,scope" &&
        x.detail.outcome === "allowed",
    ),
  ).toBe(true);
});
it("shows dispute settlement metadata without private case narrative or resolution", async () => {
  await grant(["finance"]);
  const b = await paidRefundBooking(f),
    confidential = "Private case narrative " + randomUUID();
  const c = await one(
    pool,
    "insert into public.cases(booking_id,category,description,source) values($1,'refund_review',$2,'provider') returning id",
    [b.b.id, confidential],
  );
  await pool.query(
    "insert into private.provider_disputes(id,attempt_id,case_id,charge_id,amount,currency,status,evidence_due_at,last_event_at,last_event_id) values($1,$2,$3,'ch_finance_qa',17500,'eur','needs_response',now()+interval '2 days',1,'evt_finance_qa')",
    ["du_finance_" + randomUUID(), b.a.id, c.id],
  );
  const r = await call("/v1/admin/finance/disputes?q=" + b.b.id);
  expect(r.status, JSON.stringify(r.data)).toBe(200);
  expect(r.data.items).toHaveLength(1);
  expect(r.data.items[0]).toMatchObject({
    id: c.id,
    booking_id: b.b.id,
    status: "needs_response",
    amount: 17500,
  });
  expect(JSON.stringify(r.data)).not.toContain(confidential);
  expect(r.data.items[0]).not.toHaveProperty("description");
  expect(r.data.items[0]).not.toHaveProperty("resolution");
  expect((await call(`/v1/admin/cases/${c.id}/provider-balances`)).status).toBe(
    200,
  );
});
it("authorizes idempotent refunds, captures finance email and revokes staff notification access without hiding the payer's notice", async () => {
  await grant(["finance"]);
  const b = await paidRefundBooking(f),
    v = instruction(),
    path = `/v1/admin/bookings/${b.b.id}/refund-requests`;
  const first = await call(path, "practitioner", v);
  expect(first.status, JSON.stringify(first.data)).toBe(200);
  expect((await call(path, "practitioner", v)).data.id).toBe(first.data.id);
  expect((await call(path)).data).toBeTruthy();
  const e = await one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='refund.requested'",
    [b.b.id],
  );
  const capture = await waitForNotificationCapture(
    e.id,
    f.people.practitioner.id,
  );
  expect(capture.delivery.href).toBe(`/finance?tab=bookings&q=${b.b.id}`);
  expect(mobileNotificationRoute(capture.delivery.href)).toBe(
    capture.delivery.href,
  );
  expect(isMobileDestination("/finance")).toBe(true);
  expect(
    mobileNotificationRoute(
      "/finance?tab=directory&q=hello&next=https://evil.test",
    ),
  ).toBe("/finance?q=hello");
  expect(mobileNotificationRoute("/finance/../../admin")).toBe("/profile");
  const payer = await waitForNotificationCapture(e.id, f.people.requester.id);
  expect(payer.delivery.href).toBe(`/bookings/${b.b.id}`);
  expect(await direct(e.id)).toHaveLength(1);
  expect(await direct(e.id, "aal1")).toEqual([]);
  const delivery = {
    event_id: e.id,
    user_id: f.people.practitioner.id,
    email: f.people.practitioner.email,
    account_state: "active",
  };
  expect(await canReceive(runtime, delivery)).toBe(true);
  await grant(["verification"]);
  expect((await call(path)).status).toBe(403);
  expect((await call(path, "practitioner", instruction())).status).toBe(403);
  expect(await direct(e.id)).toEqual([]);
  expect(await direct(e.id, "requester")).toHaveLength(1);
  expect(
    (await call("/v1/notifications")).data.some(
      (n: any) => n.event_id === e.id,
    ),
  ).toBe(false);
  expect(await canReceive(runtime, delivery)).toBe(false);
  expect(
    await transaction((db) => claimRefund(db, "acct_refund_offline")),
  ).toBeNull();
  expect(
    await one(
      pool,
      "select status,error from private.refund_requests where id=$1",
      [v.request_id],
    ),
  ).toMatchObject({
    status: "held",
    error: "requesting_admin_no_longer_authorized",
  });
});
it("holds a refund if finance access is removed while the provider account is being verified", async () => {
  await grant(["finance"]);
  const b = await paidRefundBooking(f),
    v = instruction();
  expect(
    (
      await call(
        `/v1/admin/bookings/${b.b.id}/refund-requests`,
        "practitioner",
        v,
      )
    ).status,
  ).toBe(200);
  let creates = 0;
  const result = await dispatchRefunds({
    accountId: "acct_refund_offline",
    verifyAccount: async () => {
      await grant([]);
    },
    createRefund: async () => {
      creates++;
      throw new Error("Unexpected provider mutation");
    },
    retrieveRefund: async () => {
      throw new Error("Unexpected provider lookup");
    },
  });
  expect(result).toBe(false);
  expect(creates).toBe(0);
  expect(
    await one(
      pool,
      "select status,error from private.refund_requests where id=$1",
      [v.request_id],
    ),
  ).toMatchObject({
    status: "held",
    error: "requesting_admin_no_longer_authorized",
  });
});
it("checks the current Auth session and permission at the mutation boundary", async () => {
  await grant(["finance"]);
  const claims = JSON.parse(
      Buffer.from(
        f.people.practitioner.token.split(".")[1],
        "base64url",
      ).toString(),
    ),
    session = claims.session_id;
  await expect(
    transaction((db) =>
      financeAuthority(db, f.people.practitioner.id, session),
    ),
  ).resolves.toBeUndefined();
  await pool.query("update auth.sessions set aal='aal1' where id=$1", [
    session,
  ]);
  try {
    await expect(
      transaction((db) =>
        financeAuthority(db, f.people.practitioner.id, session),
      ),
    ).rejects.toMatchObject({ status: 403 });
  } finally {
    await pool.query("update auth.sessions set aal='aal2' where id=$1", [
      session,
    ]);
  }
  await grant([]);
  await expect(
    transaction((db) =>
      financeAuthority(db, f.people.practitioner.id, session),
    ),
  ).rejects.toMatchObject({ status: 403 });
  expect((await call("/v1/admin/finance/export")).status).toBe(403);
});

it("rejects an HTTP refund waiting on a booking lock after finance permission is revoked", async () => {
  await grant(["finance"]);
  const b = await paidRefundBooking(f),
    v = instruction(),
    blocker = await pool.connect();
  let pending: ReturnType<typeof call> | undefined;
  try {
    await blocker.query("begin");
    const pid = (await blocker.query("select pg_backend_pid() id")).rows[0].id;
    await blocker.query(
      "select id from public.bookings where id=$1 for update",
      [b.b.id],
    );
    pending = call(
      `/v1/admin/bookings/${b.b.id}/refund-requests`,
      "practitioner",
      v,
    );
    await expect
      .poll(
        async () =>
          !!(await one(
            pool,
            "select 1 from pg_stat_activity where $1::int=any(pg_blocking_pids(pid)) and query like '%select * from public.bookings%'",
            [pid],
          )),
        { timeout: 5000 },
      )
      .toBe(true);
    await grant([]);
    await blocker.query("rollback");
    expect((await pending).status).toBe(403);
    expect(
      await one(pool, "select id from private.refund_requests where id=$1", [
        v.request_id,
      ]),
    ).toBeUndefined();
    expect(
      (
        await one(
          pool,
          "select count(*)::int n from private.outbox where resource_id=$1 and event_type='refund.requested'",
          [b.b.id],
        )
      )?.n,
    ).toBe(0);
  } finally {
    await blocker.query("rollback");
    blocker.release();
    if (pending) await pending;
  }
});
