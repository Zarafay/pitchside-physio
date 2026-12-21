import {
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
  it,
  expect,
  vi,
} from "vitest";
import { randomUUID } from "node:crypto";
import Stripe from "stripe";
import express from "express";
import type { Server } from "node:http";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { identify } from "../apps/api/src/auth.ts";
import {
  resolveAdvertRefundReview,
  advertRefundReviewRoutes,
  StripeAdvertRefundReviewProvider,
  advertRefundReviewConfigured,
} from "../apps/api/src/payments/advert-refund-review.ts";
import { processAdvertRefundEvent } from "../apps/api/src/payments/advert-refund-events.ts";
import { advertRefundSummary } from "../apps/api/src/payments/advert-refund-instructions.ts";
import { advertRefundHistory } from "../apps/api/src/payments/advert-history.ts";
import { financeNoticeContext } from "../apps/api/src/finance-notifications.ts";
import {
  createRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import {
  heldManagedRefund,
  cleanupManagedRefundReviews,
  reviewActor,
  reviewEnvelope,
  storeReviewEvent,
  reviewPlatform,
} from "./helpers/advert-refund-review-fixture.ts";
import { waitForActorBudget } from "./helpers/actor-budget.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import {
  enrollFinanceRequester,
  setRequesterFinance,
  removeRequesterStaffFixture,
  assertFinanceNoticeAccess,
} from "./helpers/delegated-finance-fixture.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
import { buildAccountExport } from "../apps/api/src/account-export.ts";
let f: RefundFixture, server: Server, url: string, served: any, aal1: string;
const runtime = runtimePool(),
  resources: string[] = [];
const actor = (who = "admin") => reviewActor(f, who);
const source = (c: any, patch: any = {}) => ({
  accountId: reviewPlatform,
  verifyAccount: vi.fn(async () => {}),
  retrieveEvent: vi.fn(async () => c.selected),
  retrieveRefund: vi.fn(async () => c.object),
  ...patch,
});
const resolve = (c: any, p = source(c), u = actor(), input = c.input) =>
  resolveAdvertRefundReview(u, c.a.id, c.r.id, input, p);
const state = (c: any) =>
  one(
    pool,
    "select * from private.advert_refund_executions where instruction_id=$1",
    [c.r.id],
  );
beforeAll(async () => {
  f = await createRefundFixture();
  aal1 = await enrollFinanceRequester(f);
  await setRequesterFinance(f, true);
  const app = express();
  app.use(express.json());
  app.use(identify);
  advertRefundReviewRoutes(app, {
    accountId: reviewPlatform,
    async verifyAccount() {},
    async retrieveEvent() {
      return served.selected;
    },
    async retrieveRefund() {
      return served.object;
    },
  });
  app.use((e: any, _q: any, r: any, _n: any) =>
    r.status(e.status || 400).json({ error: e.message }),
  );
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", r));
  url = "http://127.0.0.1:" + (server.address() as any).port;
}, 30000);
beforeEach(async () => {
  await waitForActorBudget(actor().id, [
    "advert-refund-instruction:v1",
    "advert-refund-execution:v1",
    "advert-refund-review:v1",
  ]);
}, 130000);
afterEach(() => vi.unstubAllEnvs());
afterAll(async () => {
  if (server) await new Promise<void>((r) => server.close(() => r()));
  if (f) {
    await removeRequesterStaffFixture(f, resources);
    await cleanupManagedRefundReviews(f, resources);
  }
  await runtime.end();
  await pool.end();
}, 30000);

it.each(["succeeded", "pending", "requires_action", "failed", "canceled"])(
  "reconciles verified %s evidence without another provider create",
  async (status) => {
    const c = await heldManagedRefund(f, status),
      p = source(c);
    const out = await resolve(c, p);
    expect(out.outcome).toBe(status);
    expect(p.retrieveEvent).toHaveBeenCalledWith(c.selected.id);
    expect(p.retrieveRefund).toHaveBeenCalledWith(c.object.id);
    const x = await state(c);
    expect(x.status).toBe(status);
    expect(x.hold_reason).toBeNull();
    expect(x.provider_refund_id).toBe(c.object.id);
    const receipt = await one(
      pool,
      "select * from private.advert_refund_review_resolutions where id=$1",
      [out.receipt_id],
    );
    expect(receipt.original_execution.status).toBe("uncertain");
    expect(
      receipt.original_events.some(
        (e: any) =>
          e.id === c.held.id &&
          e.status === "review" &&
          e.error === "missing_binding",
      ),
    ).toBe(true);
    expect(JSON.stringify(receipt)).not.toContain("NEVER_STORE");
    expect(receipt.evidence_fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(
      await one(
        pool,
        "select status,fingerprint from private.advert_refund_events where id=$1",
        [c.held.id],
      ),
    ).toEqual({ status: "ignored", fingerprint: c.held.fingerprint });
    const ledger = await rows(
      pool,
      "select * from public.payments where job_id=$1 and kind='refund'",
      [c.a.job_id],
    );
    expect(ledger).toHaveLength(status === "succeeded" ? 1 : 0);
    const summary = await advertRefundSummary(runtime, c.a, true);
    expect(summary.evidence_hold).toBe(false);
    expect(summary.refunded_amount).toBe(status === "succeeded" ? 1500 : 0);
    expect(
      (
        await one(
          pool,
          "select status,paid_ledger_id,published_at from private.advert_payment_orders where id=$1",
          [c.a.id],
        )
      ).status,
    ).toBe("published");
    const payer = await advertRefundHistory(actor("practitioner"), c.a.id, {});
    expect(payer.items[0]).not.toHaveProperty("last_review");
    const finance = await advertRefundHistory(actor(), c.a.id, {});
    expect(finance.items[0].last_review.id).toBe(out.receipt_id);
    const exported = JSON.parse(
      (await buildAccountExport(runtime, f.people.practitioner.id)).payload,
    ).sections.advert_refund_reviews;
    const exportedReceipt = exported.find((v: any) => v.id === out.receipt_id);
    expect(exportedReceipt).toEqual({
      id: out.receipt_id,
      order_id: c.a.id,
      instruction_id: c.r.id,
      outcome: status,
      created_at: expect.any(String),
    });
    // JSON preserves PostgreSQL microseconds; pg's Date parser has milliseconds.
    expect(Date.parse(exportedReceipt.created_at)).toBe(
      receipt.created_at.getTime(),
    );
    for (const other of [f.people.requester.id, f.people.admin.id])
      expect(
        JSON.parse((await buildAccountExport(runtime, other)).payload).sections
          .advert_refund_reviews,
      ).toEqual([]);
  },
);
it("serializes duplicate commands and supports exact replay without more provider reads", async () => {
  const c = await heldManagedRefund(f),
    p = source(c);
  const out = await Promise.all([resolve(c, p), resolve(c, p)]);
  expect(out[0]).toEqual(out[1]);
  const again = source(c, {
    verifyAccount: vi.fn(async () => {
      throw Error("Must not read provider on replay");
    }),
  });
  expect(await resolve(c, again)).toEqual(out[0]);
  expect(again.verifyAccount).not.toHaveBeenCalled();
  expect(
    await rows(
      pool,
      "select id from public.payments where idempotency_key=$1",
      ["pitchside:advert-refund-ledger:" + c.r.id],
    ),
  ).toHaveLength(1);
  await expect(
    resolve(c, p, actor(), {
      ...c.input,
      reason: "Changed replay reason must be rejected",
    }),
  ).rejects.toHaveProperty("status", 409);
  await expect(resolve(c, p, actor("requester"))).rejects.toHaveProperty(
    "status",
    409,
  );
});
it("requires current MFA finance on mounted HTTP and strict command input", async () => {
  const c = (served = await heldManagedRefund(f)),
    endpoint = `${url}/api/v1/admin/advert-payments/${c.a.id}/refund-instructions/${c.r.id}/resolve-review`;
  const send = (token: string, body: any = c.input) =>
    fetch(endpoint, {
      method: "POST",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  expect((await send(f.people.practitioner.token)).status).toBe(403);
  expect((await send(aal1)).status).toBe(403);
  expect(
    (await send(f.people.requester.token, { ...c.input, amount: 1 })).status,
  ).toBe(400);
  const ok = await send(f.people.requester.token);
  expect(ok.status, await ok.text()).toBe(200);
});
it("rechecks revoked finance authority after provider waits and before committing", async () => {
  const c = await heldManagedRefund(f),
    p = source(c, {
      retrieveRefund: vi.fn(async () => {
        await setRequesterFinance(f, false);
        return c.object;
      }),
    });
  try {
    await expect(resolve(c, p, actor("requester"))).rejects.toHaveProperty(
      "status",
      403,
    );
    expect(
      await rows(
        pool,
        "select id from private.advert_refund_review_resolutions where instruction_id=$1",
        [c.r.id],
      ),
    ).toHaveLength(0);
    expect((await state(c)).status).toBe("uncertain");
  } finally {
    await setRequesterFinance(f, true);
  }
});
it("rejects stale revisions, missing creation proof and wrong provider accounts before fetching", async () => {
  const c = await heldManagedRefund(f),
    p = source(c);
  await expect(
    resolve(c, p, actor(), {
      ...c.input,
      expected_revision: c.input.expected_revision + 1,
    }),
  ).rejects.toHaveProperty("status", 409);
  await expect(
    resolve(c, p, actor(), { ...c.input, event_id: c.held.provider_event_id }),
  ).rejects.toHaveProperty("status", 409);
  await expect(
    resolve(c, { ...p, accountId: "acct_other" }),
  ).rejects.toHaveProperty("status", 409);
  expect(p.verifyAccount).not.toHaveBeenCalled();
});
it("rejects changed event/current refund fields and preserves review atomically", async () => {
  const c = await heldManagedRefund(f);
  const cases = [
    source(c, {
      retrieveEvent: vi.fn(async () => ({
        ...c.selected,
        data: { object: { ...c.object, amount: 1501 } },
      })),
    }),
    source(c, {
      retrieveRefund: vi.fn(async () => ({ ...c.object, status: "failed" })),
    }),
    source(c, {
      retrieveRefund: vi.fn(async () => ({
        ...c.object,
        payment_intent: "pi_other",
      })),
    }),
    source(c, {
      retrieveRefund: vi.fn(async () => ({
        ...c.object,
        metadata: { ...c.object.metadata, advert_order_id: randomUUID() },
      })),
    }),
  ];
  for (const p of cases)
    await expect(resolve(c, p)).rejects.toHaveProperty("status", 409);
  expect(
    (
      await one(
        pool,
        "select status from private.advert_refund_events where id=$1",
        [c.held.id],
      )
    ).status,
  ).toBe("review");
  expect(
    await rows(
      pool,
      "select id from private.advert_refund_review_resolutions where instruction_id=$1",
      [c.r.id],
    ),
  ).toHaveLength(0);
});
it("retains holds on unavailable provider data without leaking provider error text", async () => {
  const c = await heldManagedRefund(f);
  for (const method of ["verifyAccount", "retrieveEvent", "retrieveRefund"]) {
    const p = source(c, {
      [method]: vi.fn(async () => {
        throw Error("NEVER_STORE provider secret");
      }),
    });
    await expect(resolve(c, p)).rejects.toMatchObject({
      status: 503,
      message: expect.not.stringContaining("NEVER_STORE"),
    });
  }
  expect((await state(c)).status).toBe("uncertain");
});
it("rejects live and foreign-account event envelopes", async () => {
  const c = await heldManagedRefund(f);
  for (const patch of [
    { livemode: true },
    { account: "acct_other" },
    { context: "acct_other" },
  ])
    await expect(
      resolve(
        c,
        source(c, {
          retrieveEvent: vi.fn(async () => ({ ...c.selected, ...patch })),
        }),
      ),
    ).rejects.toHaveProperty("status", 400);
});
it("fences an event inserted during provider verification", async () => {
  const c = await heldManagedRefund(f),
    p = source(c, {
      retrieveRefund: vi.fn(async () => {
        await storeReviewEvent(reviewEnvelope(c.object));
        return c.object;
      }),
    });
  await expect(resolve(c, p)).rejects.toHaveProperty("status", 409);
  expect(
    await rows(
      pool,
      "select id from private.advert_refund_review_resolutions where instruction_id=$1",
      [c.r.id],
    ),
  ).toHaveLength(0);
});
it("rolls back receipt, hold release and audit when ledger settlement fails", async () => {
  const c = await heldManagedRefund(f),
    key = "pitchside:advert-refund-ledger:" + c.r.id;
  await pool.query(
    `alter table public.payments add constraint test_refund_review_settlement check(idempotency_key<>'${key}')`,
  );
  try {
    await expect(resolve(c)).rejects.toHaveProperty("code", "23514");
  } finally {
    await pool.query(
      "alter table public.payments drop constraint test_refund_review_settlement",
    );
  }
  expect(
    (
      await one(
        pool,
        "select status from private.advert_refund_events where id=$1",
        [c.held.id],
      )
    ).status,
  ).toBe("review");
  expect(
    await rows(
      pool,
      "select id from private.advert_refund_review_resolutions where instruction_id=$1",
      [c.r.id],
    ),
  ).toHaveLength(0);
  expect(
    await rows(
      pool,
      "select id from private.audit where resource_id=$1 and event='advert.refund_review_resolved'",
      [c.a.id],
    ),
  ).toHaveLength(0);
  expect((await resolve(c)).outcome).toBe("succeeded");
});
it("keeps a paid refund ledger through contradictory failure and reconciles a fresh verified success", async () => {
  const c = await heldManagedRefund(f);
  await resolve(c);
  const paid = (await state(c)).ledger_id;
  const bad = await storeReviewEvent(
    reviewEnvelope({ ...c.object, status: "failed" }, "refund.failed"),
  );
  await pool.query(
    "update private.advert_refund_events set next_attempt_at=clock_timestamp() where id=$1",
    [bad.id],
  );
  await processAdvertRefundEvent(bad.id);
  expect((await state(c)).hold_reason).toBe("terminal_conflict");
  await expect(
    resolve(
      c,
      source(c, {
        retrieveEvent: vi.fn(async () =>
          reviewEnvelope({ ...c.object, status: "failed" }, "refund.failed"),
        ),
      }),
      actor(),
      {
        ...c.input,
        command_id: randomUUID(),
        expected_revision: (await state(c)).revision,
        event_id: bad.provider_event_id,
      },
    ),
  ).rejects.toHaveProperty("status", 409);
  const selected = reviewEnvelope(c.object),
    ev = await storeReviewEvent(selected);
  const revised = {
    ...c,
    selected,
    event: ev,
    input: {
      ...c.input,
      command_id: randomUUID(),
      expected_revision: (await state(c)).revision,
      event_id: selected.id,
    },
  };
  expect((await resolve(revised)).outcome).toBe("succeeded");
  expect((await state(c)).ledger_id).toBe(paid);
  expect(
    await rows(
      pool,
      "select id from public.payments where job_id=$1 and kind='refund'",
      [c.a.job_id],
    ),
  ).toHaveLength(1);
});
it("blocks runtime review release and immutable receipt edits; deferred guard requires complete settlement", async () => {
  const c = await heldManagedRefund(f);
  await expect(
    runtime.query(
      "update private.advert_refund_events set status='pending' where id=$1",
      [c.held.id],
    ),
  ).rejects.toHaveProperty("code", "42501");
  const observations = await rows(
    pool,
    "select id,status,error,attempts,observation_id,fingerprint from private.advert_refund_events where instruction_id=$1 order by id",
    [c.r.id],
  );
  const db = await runtime.connect();
  try {
    await db.query("begin");
    await db.query(
      `insert into private.advert_refund_review_resolutions(command_id,order_id,instruction_id,event_id,prior_revision,request_fingerprint,provider_payload,reviewed_events,outcome,actor_id,auth_session_id,reason) values($1,$2,$3,$4,$5,$6,$7,$8,'succeeded',$9,$10,$11)`,
      [
        randomUUID(),
        c.a.id,
        c.r.id,
        c.event.id,
        c.execution.revision,
        "0".repeat(64),
        c.event.payload,
        JSON.stringify(observations),
        actor().id,
        actor().auth_session_id,
        c.input.reason,
      ],
    );
    await expect(db.query("commit")).rejects.toHaveProperty("code", "23514");
  } finally {
    await db.query("rollback");
    db.release();
  }
  const out = await resolve(c);
  for (const verb of [
    "update private.advert_refund_review_resolutions set reason=reason",
    "delete from private.advert_refund_review_resolutions",
  ])
    await expect(
      runtime.query(verb + " where id=$1", [out.receipt_id]),
    ).rejects.toHaveProperty("code", "42501");
  for (const role of ["anon", "authenticated"]) {
    const d = await pool.connect();
    try {
      await d.query("begin");
      await d.query("set local role " + role);
      await expect(
        d.query("select * from private.advert_refund_review_resolutions"),
      ).rejects.toHaveProperty("code", "42501");
    } finally {
      await d.query("rollback");
      d.release();
    }
  }
});
it("captures finance and payer emails, suppresses obsolete hold mail, and revokes delegated notice access", async () => {
  const c = await heldManagedRefund(f),
    out = await resolve(c),
    e = await one(
      pool,
      "select * from private.outbox where event_type='finance.advert_refund_review_resolved' and resource_id=$1",
      [out.receipt_id],
    );
  const cap = await waitForNotificationCapture(e.id, actor("requester").id);
  expect(cap.delivery.href).toBe("/advert-payments/" + c.a.id);
  expect(
    await financeNoticeContext(runtime, e, actor("practitioner").id),
  ).toBeNull();
  await assertFinanceNoticeAccess(f, e.id, cap.delivery, true);
  const old = await one(
    pool,
    "select * from private.outbox where resource_type='advert_refund_event' and resource_id=$1",
    [c.held.id],
  );
  expect(await financeNoticeContext(runtime, old, actor().id)).toBeNull();
  const payerEvent = await one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='advert.refund_updated' and metadata->>'refund_status'='succeeded' order by created_at desc limit 1",
    [c.a.id],
  );
  expect(
    (await waitForNotificationCapture(payerEvent.id, actor("practitioner").id))
      .delivery.href,
  ).toBe("/advert-payments/" + c.a.id);
  try {
    await setRequesterFinance(f, false);
    await assertFinanceNoticeAccess(f, e.id, cap.delivery, false);
  } finally {
    await setRequesterFinance(f, true);
  }
}, 30000);
it("uses only pinned-account GET requests in the production adapter", async () => {
  for (const [k, v] of Object.entries({
    APP_ENV: "local",
    PAYMENT_PROVIDER: "stripe_test",
    STRIPE_ADVERT_REFUND_REVIEW_ENABLED: "true",
    STRIPE_SECRET_KEY: "sk_test_no_network",
    STRIPE_ACCOUNT_ID: reviewPlatform,
  }))
    vi.stubEnv(k, v);
  expect(advertRefundReviewConfigured()).toBe(true);
  const calls: any[] = [];
  const adapter = new StripeAdvertRefundReviewProvider(
    Stripe.createFetchHttpClient(async (input: any, init: any) => {
      calls.push({
        url: String(input),
        method: init.method,
        headers: init.headers,
      });
      return new Response(
        JSON.stringify(
          String(input).endsWith("/account") ? { id: reviewPlatform } : {},
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }),
  );
  await adapter.verifyAccount();
  await adapter.retrieveEvent("evt_verified");
  await adapter.retrieveRefund("re_verified");
  expect(calls.map((c) => [new URL(c.url).pathname, c.method])).toEqual([
    ["/v1/account", "GET"],
    ["/v1/events/evt_verified", "GET"],
    ["/v1/refunds/re_verified", "GET"],
  ]);
  expect(JSON.stringify(calls)).not.toContain("Stripe-Account");
  vi.stubEnv("STRIPE_ADVERT_REFUND_REVIEW_ENABLED", "false");
  expect(advertRefundReviewConfigured()).toBe(false);
});
