import { beforeAll, afterAll, beforeEach, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import express from "express";
import type { Server } from "node:http";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { identify } from "../apps/api/src/auth.ts";
import { prepareAdvertOrder } from "../apps/api/src/payments/advert-orders.ts";
import {
  projectAdvertEvent,
  storeAdvertEvent,
} from "../apps/api/src/payments/advert-webhook.ts";
import { processAdvertEvent } from "../apps/api/src/payments/advert-events.ts";
import {
  requestAdvertRefund,
  cancelAdvertRefund,
  advertRefundInstructionRoutes,
} from "../apps/api/src/payments/advert-refund-instructions.ts";
import {
  advertOrderDetail,
  advertRefundHistory,
} from "../apps/api/src/payments/advert-history.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import {
  enrollFinanceRequester,
  setRequesterFinance,
  removeRequesterStaffFixture,
  assertFinanceNoticeAccess,
} from "./helpers/delegated-finance-fixture.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
import { rateLimitKey } from "../apps/api/src/rate-limit.ts";

let f: RefundFixture, aal1: string, server: Server, url: string;
const runtime = runtimePool(),
  reason = "Verified original advert payment refund review";
const actor = (who = "admin") => ({
  ...f.people[who],
  mfa_verified: true,
  staff_permissions: who === "requester" ? ["finance"] : [],
  auth_session_id: JSON.parse(
    Buffer.from(f.people[who].token.split(".")[1], "base64url").toString(),
  ).session_id,
});
async function prepared(capture = true, closed = false) {
  const u = actor("practitioner");
  const j = await one(
    pool,
    "insert into public.jobs(owner_id,payer_id,title,sport,county,venue,starts_at,arrival_at,ends_at,cover_type,status) values($1,$1,'Advert refund instruction QA','Rugby','Dublin','Synthetic venue',now()+interval '60 days',now()+interval '60 days',now()+interval '120 days','seasonal','awaiting_payment') returning *",
    [u.id],
  );
  f.jobs.push(j.id);
  const r = await prepareAdvertOrder(
    u,
    j.id,
    { expected_cycle: 0, expected_version: j.version },
    {
      accountId: "acct_refund_instruction",
      async verifyAccount() {},
      async retrieveIntent() {
        throw Error("Unused");
      },
      async createIntent(a: any) {
        const id = "pi_instruction_" + a.id.replaceAll("-", "");
        return {
          id,
          livemode: false,
          amount: a.amount,
          currency: a.currency,
          status: "requires_payment_method",
          metadata: { advert_order_id: a.id, job_id: a.job_id },
          client_secret: id + "_secret_LOCAL",
        };
      },
    },
  );
  let a = await one(
    pool,
    "select * from private.advert_payment_orders where id=$1",
    [r.order_id],
  );
  if (closed)
    await pool.query("update public.jobs set status='closed' where id=$1", [
      j.id,
    ]);
  if (capture) {
    const e: any = {
      id: "evt_instruction_" + a.id.replaceAll("-", ""),
      type: "payment_intent.succeeded",
      created: Math.floor(Date.now() / 1000),
      livemode: false,
      data: {
        object: {
          id: a.provider_object_id,
          livemode: false,
          status: "succeeded",
          amount: a.amount,
          amount_received: a.amount,
          currency: a.currency,
          metadata: { advert_order_id: a.id, job_id: a.job_id },
        },
      },
    };
    const stored = await transaction((db) =>
      storeAdvertEvent(db, projectAdvertEvent(e), a.platform_id, "webhook"),
    );
    await processAdvertEvent(stored.id);
    a = await one(
      pool,
      "select * from private.advert_payment_orders where id=$1",
      [a.id],
    );
  }
  return a;
}
const command = (a: any, amount = a.amount) => ({
  request_id: randomUUID(),
  amount,
  expected_remaining: a.amount,
  reason,
});
beforeAll(async () => {
  f = await createRefundFixture();
  aal1 = await enrollFinanceRequester(f);
  await setRequesterFinance(f, true);
  const app = express();
  app.use(express.json());
  app.use(identify);
  advertRefundInstructionRoutes(app);
  app.use((e: any, _q: any, r: any, _n: any) =>
    r.status(e.status || 400).json({ error: e.message }),
  );
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", r));
  url = "http://127.0.0.1:" + (server.address() as any).port;
}, 30000);
beforeEach(async () => {
  const b = await one(
    pool,
    "select hits,greatest(0,ceil(extract(epoch from expires_at-clock_timestamp())))::int seconds from private.rate_limit_buckets where key_hash=$1",
    [
      rateLimitKey(
        process.env.RATE_LIMIT_SECRET!,
        "advert-refund-instruction:v1",
        f.people.admin.id,
      ),
    ],
  );
  if (b?.hits >= 7 && b.seconds > 0)
    await new Promise((r) => setTimeout(r, (b.seconds + 1) * 1000));
}, 65000);
afterAll(async () => {
  if (server) await new Promise<void>((r) => server.close(() => r()));
  if (f) {
    const decisions = await rows(
      pool,
      "delete from private.advert_refund_decisions where instruction_id in(select id from private.advert_refund_instructions where job_id=any($1::uuid[])) returning id",
      [f.jobs],
    );
    const instructions = await rows(
      pool,
      "delete from private.advert_refund_instructions where job_id=any($1::uuid[]) returning id",
      [f.jobs],
    );
    const events = await rows(
      pool,
      "select id from private.advert_provider_events where job_id=any($1::uuid[])",
      [f.jobs],
    );
    const orders = await rows(
      pool,
      "delete from private.advert_payment_orders where job_id=any($1::uuid[]) returning id",
      [f.jobs],
    );
    await pool.query(
      "delete from public.payments where job_id=any($1::uuid[]) and kind in('advert','refund')",
      [f.jobs],
    );
    const resources = [...decisions, ...instructions, ...events, ...orders].map(
      (x) => x.id,
    );
    await removeRequesterStaffFixture(f, resources);
    await cleanupRefundFixture(f, { resources });
    await pool.query(
      "delete from private.advert_provider_events where id=any($1::uuid[])",
      [events.map((x) => x.id)],
    );
  }
  await runtime.end();
  await pool.end();
}, 30000);

it("reserves a partial amount, journals an immutable decision, and preserves publication/capture", async () => {
  const a = await prepared(),
    v = command(a, 1000),
    r = await requestAdvertRefund(actor(), a.id, v);
  expect(r.status).toBe("queued");
  expect(r.message).toContain("Recording an instruction does not return funds");
  const detail = await advertOrderDetail(actor(), a.id);
  expect(detail.refunds).toMatchObject({
    reserved_amount: 1000,
    refundable_amount: a.amount - 1000,
    refunded_amount: 0,
    dispatch_enabled: false,
  });
  expect(detail.refunds.recent_instructions[0].reason).toBe(reason);
  const payer = await advertOrderDetail(actor("practitioner"), a.id);
  expect(payer.refunds.recent_instructions[0].reason).toBeUndefined();
  expect(payer.refunds.can_request).toBeUndefined();
  expect(
    await one(
      pool,
      "select status,captured_at,published_at,paid_ledger_id from private.advert_payment_orders where id=$1",
      [a.id],
    ),
  ).toEqual({
    status: a.status,
    captured_at: a.captured_at,
    published_at: a.published_at,
    paid_ledger_id: a.paid_ledger_id,
  });
  expect(
    await rows(
      pool,
      "select * from private.advert_refund_decisions where instruction_id=$1",
      [r.id],
    ),
  ).toHaveLength(1);
  expect(
    await rows(
      pool,
      "select * from public.payments where job_id=$1 and kind='refund'",
      [a.job_id],
    ),
  ).toHaveLength(0);
});
it("replays identical concurrent requests once and rejects changed intent", async () => {
  const a = await prepared(),
    v = command(a);
  const result = await Promise.all([
    requestAdvertRefund(actor(), a.id, v),
    requestAdvertRefund(actor(), a.id, v),
  ]);
  expect(result[0]).toEqual(result[1]);
  expect(
    await one(
      pool,
      "select count(*)::int n from private.advert_refund_decisions where instruction_id=$1",
      [v.request_id],
    ),
  ).toEqual({ n: 1 });
  await expect(
    requestAdvertRefund(actor(), a.id, { ...v, amount: 1 }),
  ).rejects.toHaveProperty("status", 409);
});
it("serializes competing instructions and rejects stale refundable totals", async () => {
  const a = await prepared();
  const results = await Promise.allSettled([
    requestAdvertRefund(actor(), a.id, command(a, 3000)),
    requestAdvertRefund(actor(), a.id, command(a, 3000)),
  ]);
  expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  expect((await advertOrderDetail(actor(), a.id)).refunds.reserved_amount).toBe(
    3000,
  );
  await expect(
    requestAdvertRefund(actor(), a.id, command(a, 100)),
  ).rejects.toHaveProperty("status", 409);
  await requestAdvertRefund(actor(), a.id, {
    ...command(a, a.amount - 3000),
    expected_remaining: a.amount - 3000,
  });
  expect(
    (await advertOrderDetail(actor(), a.id)).refunds.refundable_amount,
  ).toBe(0);
});
it("cancels only an unsent instruction, retains both receipts, and releases its reservation", async () => {
  const a = await prepared(),
    v = command(a),
    r = await requestAdvertRefund(actor(), a.id, v);
  const cancel = {
    command_id: randomUUID(),
    expected_revision: 1,
    reason: "Cancel unsent instruction after finance review",
  };
  const results = await Promise.all([
    cancelAdvertRefund(actor(), a.id, r.id, cancel),
    cancelAdvertRefund(actor(), a.id, r.id, cancel),
  ]);
  expect(results[0]).toEqual(results[1]);
  expect(results[0].status).toBe("cancelled");
  expect(
    (await advertOrderDetail(actor(), a.id)).refunds.refundable_amount,
  ).toBe(a.amount);
  expect(await requestAdvertRefund(actor(), a.id, v)).toEqual(results[0]);
  expect(
    await rows(
      pool,
      "select status from private.advert_refund_decisions where instruction_id=$1 order by revision",
      [r.id],
    ),
  ).toEqual([{ status: "queued" }, { status: "cancelled" }]);
  await expect(
    cancelAdvertRefund(actor(), a.id, r.id, {
      ...cancel,
      reason: "Different cancellation reason",
    }),
  ).rejects.toHaveProperty("status", 409);
});
it("rejects stale cancellation, missing instruction, and cross-order replay", async () => {
  const a = await prepared(),
    b = await prepared(),
    v = command(a),
    r = await requestAdvertRefund(actor(), a.id, v);
  await expect(
    cancelAdvertRefund(actor(), a.id, r.id, {
      command_id: randomUUID(),
      expected_revision: 2,
      reason,
    }),
  ).rejects.toHaveProperty("status", 409);
  await expect(
    cancelAdvertRefund(actor(), b.id, r.id, {
      command_id: randomUUID(),
      expected_revision: 1,
      reason,
    }),
  ).rejects.toHaveProperty("status", 404);
  await expect(requestAdvertRefund(actor(), b.id, v)).rejects.toHaveProperty(
    "status",
    409,
  );
});
it("allows finance to reserve a captured but unpublished late payment without publishing it", async () => {
  const a = await prepared(true, true);
  expect(a.review_reason).toBe("late_capture");
  await requestAdvertRefund(actor(), a.id, command(a));
  expect(
    await one(
      pool,
      "select status,published_at,review_reason from private.advert_payment_orders where id=$1",
      [a.id],
    ),
  ).toEqual({
    status: "review_required",
    published_at: null,
    review_reason: "late_capture",
  });
  expect(
    (await one(pool, "select status from public.jobs where id=$1", [a.job_id]))
      .status,
  ).toBe("closed");
});
it("rejects uncaptured funds, negative amounts, over-refunds and extra flags", async () => {
  const a = await prepared(false);
  await expect(
    requestAdvertRefund(actor(), a.id, command(a)),
  ).rejects.toHaveProperty("status", 409);
  const b = await prepared();
  for (const patch of [
    { amount: -1 },
    { amount: 0 },
    { amount: b.amount + 1 },
    { force: true },
    { reason: "short" },
  ])
    await expect(
      requestAdvertRefund(actor(), b.id, { ...command(b), ...patch }),
    ).rejects.toThrow();
  expect((await advertOrderDetail(actor(), b.id)).refunds.reserved_amount).toBe(
    0,
  );
});
it("requires current finance permission and a live MFA session", async () => {
  const a = await prepared();
  await expect(
    requestAdvertRefund(actor("practitioner"), a.id, command(a)),
  ).rejects.toHaveProperty("status", 403);
  await expect(
    requestAdvertRefund(
      { ...actor(), auth_session_id: undefined },
      a.id,
      command(a),
    ),
  ).rejects.toHaveProperty("status", 403);
  await expect(
    requestAdvertRefund(
      { ...actor(), auth_session_id: randomUUID() },
      a.id,
      command(a),
    ),
  ).rejects.toHaveProperty("status", 403);
  await setRequesterFinance(f, false);
  try {
    await expect(
      requestAdvertRefund(actor("requester"), a.id, command(a)),
    ).rejects.toHaveProperty("status", 403);
  } finally {
    await setRequesterFinance(f, true);
  }
});
it("defends immutable instructions and decision receipts at the actual restricted SQL boundary", async () => {
  const a = await prepared(),
    r = await requestAdvertRefund(actor(), a.id, command(a, 1000));
  await expect(
    runtime.query(
      "update private.advert_refund_instructions set amount=1 where id=$1",
      [r.id],
    ),
  ).rejects.toHaveProperty("code", "42501");
  await expect(
    runtime.query(
      "delete from private.advert_refund_instructions where id=$1",
      [r.id],
    ),
  ).rejects.toHaveProperty("code", "42501");
  await expect(
    runtime.query(
      "update private.advert_refund_decisions set reason='changed record' where instruction_id=$1",
      [r.id],
    ),
  ).rejects.toHaveProperty("code", "42501");
  await expect(
    pool.query(
      "update private.advert_refund_decisions set reason='changed record' where instruction_id=$1",
      [r.id],
    ),
  ).rejects.toHaveProperty("code", "42501");
  await expect(
    pool.query(
      "update private.advert_refund_instructions set object_id='pi_wrong' where id=$1",
      [r.id],
    ),
  ).rejects.toHaveProperty("code", "42501");
  await expect(
    runtime.query(
      "insert into private.advert_refund_instructions(id,order_id,job_id,payer_id,capture_ledger_id,platform_id,object_id,amount,currency,expected_remaining,reason,actor_id,auth_session_id) select $2,order_id,job_id,payer_id,capture_ledger_id,platform_id,object_id,amount,currency,expected_remaining,reason,actor_id,auth_session_id from private.advert_refund_instructions where id=$1",
      [r.id, randomUUID()],
    ),
  ).rejects.toHaveProperty("code", "23514");
});
it("delivers precise payer/finance notices; revocation and later phase suppress stale notices", async () => {
  const a = await prepared(),
    r = await requestAdvertRefund(actor("requester"), a.id, command(a, 1000));
  const event = await one(
    pool,
    "select id from private.outbox where resource_id=$1 and event_type='advert.refund_updated' and metadata->>'refund_instruction_id'=$2",
    [a.id, r.id],
  );
  const staff = await waitForNotificationCapture(
      event.id,
      f.people.requester.id,
    ),
    payer = await waitForNotificationCapture(
      event.id,
      f.people.practitioner.id,
    );
  expect(staff.delivery.href).toBe("/advert-payments/" + a.id);
  expect(payer.delivery.body).toContain("Funds have not been returned");
  await assertFinanceNoticeAccess(f, event.id, staff.delivery, true);
  await setRequesterFinance(f, false);
  await assertFinanceNoticeAccess(f, event.id, staff.delivery, false);
  await setRequesterFinance(f, true);
  const cancel = await cancelAdvertRefund(actor(), a.id, r.id, {
    command_id: randomUUID(),
    expected_revision: 1,
    reason: "Cancelled before any provider dispatch occurred",
  });
  expect(cancel.status).toBe("cancelled");
  await assertFinanceNoticeAccess(f, event.id, staff.delivery, false);
  const changed = await one(
    pool,
    "select id from private.outbox where resource_id=$1 and event_type='advert.refund_updated' and metadata->>'refund_instruction_id'=$2 and metadata->>'refund_revision'='2'",
    [a.id, r.id],
  );
  const capture = await waitForNotificationCapture(
    changed.id,
    f.people.practitioner.id,
  );
  expect(capture.delivery.body).toContain("No refund was sent");
});
it("mounts strict routes with guest, payer and AAL1 denial", async () => {
  const a = await prepared(),
    path =
      url + "/api/v1/admin/advert-payments/" + a.id + "/refund-instructions",
    body = command(a);
  for (const [token, status] of [
    [null, 401],
    [f.people.practitioner.token, 403],
    [aal1, 403],
  ] as const) {
    const r = await fetch(path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: "Bearer " + token } : {}),
      },
      body: JSON.stringify(body),
    });
    expect(r.status).toBe(status);
  }
  const r = await fetch(path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer " + f.people.requester.token,
    },
    body: JSON.stringify(body),
  });
  expect(r.status).toBe(200);
  expect(r.headers.get("cache-control")).toBe("no-store");
  expect((await r.json()).status).toBe("queued");
});

it("reads refund history with payer redaction and current finance authority", async () => {
  const a = await prepared(),
    r = await requestAdvertRefund(actor(), a.id, command(a, 1000));
  const payer = await advertRefundHistory(actor("practitioner"), a.id, {});
  expect(payer.items).toHaveLength(1);
  expect(payer.items[0].id).toBe(r.id);
  expect(payer.items[0].reason).toBeUndefined();
  for (const field of ["can_cancel", "can_dispatch", "can_refresh"])
    expect(payer.items[0]).not.toHaveProperty(field);
  const staff = await advertRefundHistory(actor("requester"), a.id, {});
  expect(staff.items[0].reason).toBe(reason);
  expect(staff.items[0]).toMatchObject({
    can_cancel: true,
    can_dispatch: false,
    can_refresh: false,
  });
  await expect(
    advertRefundHistory(actor("practitioner"), a.id, { before: randomUUID() }),
  ).rejects.toThrow();
  await setRequesterFinance(f, false);
  try {
    await expect(
      advertRefundHistory(actor("requester"), a.id, {}),
    ).rejects.toHaveProperty("status", 404);
  } finally {
    await setRequesterFinance(f, true);
  }
});
