import { beforeAll, afterAll, it, expect } from "vitest";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { randomUUID } from "node:crypto";
import Stripe from "stripe";
import { pool, one, rows } from "../apps/api/src/db.ts";
import { prepareAdvertOrder } from "../apps/api/src/payments/advert-orders.ts";
import { receiveAdvertEvent } from "../apps/api/src/payments/advert-webhook.ts";
import { processAdvertEvent } from "../apps/api/src/payments/advert-events.ts";
import {
  advertOrderPage,
  advertOrderDetail,
  advertEventPage,
} from "../apps/api/src/payments/advert-history.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import {
  enrollFinanceRequester,
  removeRequesterStaffFixture,
} from "./helpers/delegated-finance-fixture.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { mobileNotificationRoute } from "../packages/contracts/src/notification-route.ts";
import {
  isMobileDestination,
  parentDestination,
} from "../packages/contracts/src/navigation.ts";
let f: RefundFixture, aal1: string;
const events: string[] = [],
  platform = "acct_advert_history";
const actor = (who = "practitioner") => ({
  ...f.people[who],
  auth_session_id: JSON.parse(
    Buffer.from(f.people[who].token.split(".")[1], "base64url").toString(),
  ).session_id,
  mfa_verified: who !== "practitioner",
  staff_permissions: who === "requester" ? ["finance"] : [],
});
async function call(path: string, who = "practitioner", body?: any) {
  const r = await fetch("http://127.0.0.1:4100/api" + path, {
    method: body ? "POST" : "GET",
    headers: {
      ...(who === "guest"
        ? {}
        : {
            authorization:
              "Bearer " + (who === "aal1" ? aal1 : f.people[who].token),
          }),
      "content-type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, data: await r.json() };
}
async function grant(permissions: string[]) {
  const p = "/v1/admin/staff/" + f.people.requester.id,
    current = await call(p, "admin");
  if (
    JSON.stringify([...permissions].sort()) ===
    JSON.stringify(current.data.permissions)
  )
    return;
  const r = await call(p, "admin", {
    expected_revision: current.data.revision,
    permissions,
    reason: permissions.length ? "role_change" : "access_removed",
  });
  expect(r.status, JSON.stringify(r.data)).toBe(200);
}
async function order(paid = true) {
  const j = await one(
    pool,
    "insert into public.jobs(owner_id,payer_id,title,sport,county,venue,starts_at,arrival_at,ends_at,cover_type,status) values($1,$1,'Original advert title','Rugby','Dublin','Synthetic ground',now()+interval '30 days',now()+interval '30 days',now()+interval '100 days','seasonal','awaiting_payment') returning *",
    [f.people.practitioner.id],
  );
  f.jobs.push(j.id);
  const result = await prepareAdvertOrder(
    actor(),
    j.id,
    { expected_cycle: 0, expected_version: 1 },
    {
      accountId: platform,
      verifyAccount: async () => {},
      retrieveIntent: async () => {
        throw Error("Unused");
      },
      createIntent: async (a) => {
        const id = "pi_history_" + a.id.replaceAll("-", "");
        return {
          id,
          livemode: false,
          status: "requires_payment_method",
          amount: a.amount,
          currency: a.currency,
          metadata: { advert_order_id: a.id, job_id: a.job_id },
          client_secret: id + "_secret_PRIVATE",
        };
      },
    },
  );
  const a = await one(
    pool,
    "select * from private.advert_payment_orders where id=$1",
    [result.order_id],
  );
  if (paid) await update(a, "payment_intent.succeeded");
  return { a, j };
}
async function update(a: any, type: string, override: any = {}) {
  const payload = JSON.stringify({
    id: "evt_history_" + randomUUID().replaceAll("-", ""),
    type,
    created: Math.floor(Date.now() / 1000),
    livemode: false,
    data: {
      object: {
        id: a.provider_object_id,
        livemode: false,
        amount: a.amount,
        amount_received: a.amount,
        currency: "eur",
        status:
          type === "payment_intent.succeeded"
            ? "succeeded"
            : "requires_payment_method",
        metadata: { advert_order_id: a.id, job_id: a.job_id },
        client_secret: "PRIVATE",
        billing_details: { email: "PRIVATE" },
        ...override,
      },
    },
  });
  const secret = "whsec_local_history",
    signature = Stripe.webhooks.generateTestHeaderString({ payload, secret });
  await receiveAdvertEvent(Buffer.from(payload), signature, secret, platform);
  const e = await one(
    pool,
    "select * from private.advert_provider_events where provider_event_id=$1",
    [JSON.parse(payload).id],
  );
  events.push(e.id);
  await processAdvertEvent(e.id);
  return e;
}
beforeAll(async () => {
  await waitForSharedIPBudget();
  f = await createRefundFixture();
  aal1 = await enrollFinanceRequester(f);
}, 65000);
afterAll(async () => {
  if (f) {
    const resources = [...events];
    await removeRequesterStaffFixture(f, resources);
    const orders = await rows(
      pool,
      "delete from private.advert_payment_orders where job_id=any($1::uuid[]) returning id",
      [f.jobs],
    );
    resources.push(...orders.map((x) => x.id));
    await pool.query(
      "delete from public.payments where job_id=any($1::uuid[]) and kind='advert'",
      [f.jobs],
    );
    await cleanupRefundFixture(f, { resources });
    await pool.query(
      "delete from private.advert_provider_events where id=any($1::uuid[])",
      [events],
    );
  }
  await pool.end();
}, 30000);
it("keeps original financial title and receipt access after ownership change while denying the new owner", async () => {
  const { a, j } = await order();
  await pool.query(
    "update public.jobs set owner_id=$2,payer_id=$2,title='Private changed title' where id=$1",
    [j.id, f.people.requester.id],
  );
  const r = await call("/v1/advert-payments/" + a.id);
  expect(r.status).toBe(200);
  expect(r.data).toMatchObject({
    advert_title: "Original advert title",
    amount: 4900,
    is_payer: true,
    finance: false,
    advert_href: null,
  });
  expect(JSON.stringify(r.data)).not.toMatch(
    /Private changed|provider_object_id|platform_id|payer_id|PRIVATE|claim_token|lease_until/,
  );
  expect((await call("/v1/advert-payments/" + a.id, "requester")).status).toBe(
    404,
  );
  const list = await call("/v1/advert-payments");
  expect(list.status, JSON.stringify(list.data)).toBe(200);
  expect(list.data.items.some((x: any) => x.id === a.id)).toBe(true);
  const otherList = await call("/v1/advert-payments", "requester");
  expect(otherList.status, JSON.stringify(otherList.data)).toBe(200);
  expect(otherList.data.items).toHaveLength(0);
  const history = await call("/v1/advert-payments/" + a.id + "/history");
  expect(history.status, JSON.stringify(history.data)).toBe(200);
  expect(history.data.items).toHaveLength(1);
  expect(history.data.items[0].event_type).toBe("payment_intent.succeeded");
  expect(JSON.stringify(history.data)).not.toMatch(
    /provider_event_id|PRIVATE|payload|fingerprint/,
  );
});
it("uses stable receipt links in captured email, inbox and mobile routing", async () => {
  const { a } = await order();
  const e = await one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='advert.payment_succeeded'",
    [a.id],
  );
  const capture = await waitForNotificationCapture(e.id, a.payer_id);
  const href = "/advert-payments/" + a.id;
  expect(capture.delivery.href).toBe(href);
  expect(mobileNotificationRoute(href)).toBe(href);
  expect(isMobileDestination(href)).toBe(true);
  expect(parentDestination(href, "mobile")).toBe("/advert-payments");
  const n = await one(
    pool,
    "select * from public.notifications where event_id=$1 and user_id=$2",
    [e.id, a.payer_id],
  );
  expect((await call("/v1/notifications/" + n.id)).data.href).toBe(href);
  const direct = await fetch(
    `${process.env.SUPABASE_URL}/rest/v1/notifications?id=eq.${n.id}&select=href`,
    {
      headers: {
        apikey: process.env.SUPABASE_ANON_KEY!,
        authorization: "Bearer " + f.people.practitioner.token,
      },
    },
  );
  expect(await direct.json()).toEqual([{ href }]);
});
it("denies guest, ordinary users, other departments and password-only finance access", async () => {
  const { a } = await order();
  for (const path of [
    "/v1/advert-payments",
    "/v1/advert-payments/" + a.id,
    "/v1/advert-payments/" + a.id + "/history",
    "/v1/admin/advert-payments",
    "/v1/admin/advert-events",
  ])
    expect((await call(path, "guest")).status).toBe(401);
  for (const role of [[], ["support"], ["verification"]]) {
    await grant(role);
    expect((await call("/v1/admin/advert-payments", "requester")).status).toBe(
      403,
    );
    expect((await call("/v1/admin/advert-events", "requester")).status).toBe(
      403,
    );
    expect(
      (await call("/v1/advert-payments/" + a.id, "requester")).status,
    ).toBe(404);
  }
  await grant(["finance"]);
  expect((await call("/v1/admin/advert-payments", "aal1")).status).toBe(403);
  await grant([]);
});
it("provides finance queues and immutable event history with a protected-read audit, then revokes access", async () => {
  const { a } = await order(false);
  const e = await update(a, "payment_intent.succeeded", { amount_received: 0 });
  await grant(["finance"]);
  const list = await call("/v1/admin/advert-payments?q=" + a.id, "requester");
  expect(list.status).toBe(200);
  expect(list.data.items).toHaveLength(1);
  expect(list.data.items[0].review_reason).toBe("event_mismatch");
  const queue = await call("/v1/admin/advert-events?q=" + e.id, "requester");
  expect(queue.status).toBe(200);
  expect(queue.data.items).toHaveLength(1);
  expect(queue.data.items[0]).toMatchObject({
    advert_order_id: a.id,
    error: "event_mismatch",
  });
  const details = await call("/v1/advert-payments/" + a.id, "requester");
  expect(details.data).toMatchObject({
    finance: true,
    provider_object_id: a.provider_object_id,
  });
  const history = await call(
    "/v1/advert-payments/" + a.id + "/history",
    "requester",
  );
  expect(history.data.items[0].error).toBe("event_mismatch");
  expect(
    await one(
      pool,
      "select 1 from private.audit where actor_id=$1 and resource_id=$2 and event='staff.protected_read' and detail->>'scope'='finance_advert_orders'",
      [f.people.requester.id, a.id],
    ),
  ).toBeTruthy();
  await grant([]);
  expect((await call("/v1/advert-payments/" + a.id, "requester")).status).toBe(
    404,
  );
  expect(
    (await call("/v1/advert-payments/" + a.id + "/history", "requester"))
      .status,
  ).toBe(404);
  await expect(advertEventPage(actor("requester"), {})).rejects.toMatchObject({
    status: 403,
  });
});
it("links finance reconciliation notifications directly to the advert event queue", async () => {
  const { a } = await order(false),
    e = await update(a, "payment_intent.succeeded", { amount_received: 0 });
  const n = await one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='finance.reconciliation_mismatch'",
    [e.id],
  );
  const capture = await waitForNotificationCapture(n.id, f.people.admin.id);
  expect(capture.delivery.href).toBe("/finance?tab=advert_events&q=" + e.id);
  expect(mobileNotificationRoute(capture.delivery.href)).toBe(
    capture.delivery.href,
  );
});
it("paginates scoped payer records without leaks and rejects replayed cursors for another user or filter", async () => {
  const { a } = await order(false),
    prefix = "Pager " + randomUUID();
  await pool.query("update public.jobs set title=$2 where id=$1", [
    a.job_id,
    prefix,
  ]);
  for (let i = 2; i <= 29; i++)
    await pool.query(
      "insert into private.advert_payment_orders(job_id,payer_id,target_cycle,job_version,amount,currency,duration_days,policy_version,platform_id,advert_title) values($1,$2,$3,1,4900,'eur',30,'draft-v2',$4,$5)",
      [a.job_id, a.payer_id, i, platform, prefix],
    );
  const first = await advertOrderPage(actor(), { q: prefix });
  expect(first.total).toBe(28);
  expect(first.next_cursor).toBeTruthy();
  const next = await advertOrderPage(actor(), {
    q: prefix,
    after: first.next_cursor,
  });
  expect(new Set([...first.items, ...next.items].map((x) => x.id)).size).toBe(
    28,
  );
  await expect(
    advertOrderPage(actor("requester"), {
      q: prefix,
      after: first.next_cursor,
    }),
  ).rejects.toMatchObject({ status: 400 });
  await expect(
    advertOrderPage(actor(), {
      q: prefix,
      filter: "paid",
      after: first.next_cursor,
    }),
  ).rejects.toMatchObject({ status: 400 });
});
it("fails closed for suspended accounts and invalid sessions even when a caller holds an old profile object", async () => {
  const { a } = await order();
  const u = actor();
  await pool.query(
    "update public.profiles set verification_status='suspended' where id=$1",
    [u.id],
  );
  try {
    await expect(advertOrderDetail(u, a.id)).rejects.toMatchObject({
      status: 403,
    });
  } finally {
    await pool.query(
      "update public.profiles set verification_status='verified' where id=$1",
      [u.id],
    );
  }
  await expect(
    advertOrderDetail({ ...u, auth_session_id: randomUUID() }, a.id),
  ).rejects.toMatchObject({ status: 403 });
});
