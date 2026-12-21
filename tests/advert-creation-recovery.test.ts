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
import express from "express";
import type { Server } from "node:http";
import Stripe from "stripe";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { identify } from "../apps/api/src/auth.ts";
import { prepareAdvertOrder } from "../apps/api/src/payments/advert-orders.ts";
import { advertOrderDetail } from "../apps/api/src/payments/advert-history.ts";
import {
  reconcileAdvertCreation,
  advertCreationRecoveryConfigured,
  StripeAdvertCreationProvider,
  advertCreationRecoveryRoutes,
} from "../apps/api/src/payments/advert-creation-recovery.ts";
import {
  storeAdvertEvent,
  projectAdvertEvent,
} from "../apps/api/src/payments/advert-webhook.ts";
import { processAdvertEvent } from "../apps/api/src/payments/advert-events.ts";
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
import { rateLimitKey } from "../apps/api/src/rate-limit.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
const platform = "acct_creation_recovery",
  reason = "Verified original creation request evidence",
  runtime = runtimePool();
let f: RefundFixture, aal1: string, server: Server, url: string, served: any;
const actor = (name = "admin") => ({
  ...f.people[name],
  mfa_verified: true,
  staff_permissions: name === "requester" ? ["finance"] : [],
  auth_session_id: JSON.parse(
    Buffer.from(f.people[name].token.split(".")[1], "base64url").toString(),
  ).session_id,
});
async function unbound(payer = "practitioner") {
  const j = await one(
    pool,
    "insert into public.jobs(owner_id,payer_id,title,sport,county,venue,starts_at,arrival_at,ends_at,cover_type,status) values($1,$1,'Creation recovery QA','Rugby','Dublin','Synthetic ground',now()+interval '60 days',now()+interval '60 days',now()+interval '120 days','seasonal','awaiting_payment') returning *",
    [f.people[payer].id],
  );
  f.jobs.push(j.id);
  await expect(
    prepareAdvertOrder(
      actor(payer),
      j.id,
      { expected_cycle: 0, expected_version: 1 },
      {
        accountId: platform,
        async verifyAccount() {},
        async retrieveIntent() {
          throw Error("Unused");
        },
        async createIntent() {
          throw Error("Synthetic lost creation response");
        },
      },
    ),
  ).rejects.toMatchObject({ status: 503 });
  return one(
    pool,
    "select * from private.advert_payment_orders where job_id=$1",
    [j.id],
  );
}
function evidence(a: any) {
  const intent: any = {
    id: "pi_creation_" + a.id.replaceAll("-", ""),
    object: "payment_intent",
    amount: a.amount,
    amount_received: 0,
    currency: a.currency,
    livemode: false,
    status: "requires_payment_method",
    metadata: {
      advert_order_id: a.id,
      job_id: a.job_id,
      secret: "NEVER_STORE",
    },
    client_secret: "NEVER_STORE",
    billing_details: { email: "NEVER_STORE" },
  };
  const event: any = {
    id: "evt_creation_" + a.id.replaceAll("-", ""),
    object: "event",
    type: "payment_intent.created",
    livemode: false,
    created: Math.floor(new Date(a.create_started_at).getTime() / 1000),
    request: {
      id: "req_creation_" + a.id.replaceAll("-", ""),
      idempotency_key: `pitchside:advert-intent:${a.id}`,
    },
    data: { object: structuredClone(intent) },
  };
  return { intent, event };
}
function provider(e: any, patch: any = {}) {
  return {
    accountId: platform,
    verifyAccount: vi.fn(async () => {}),
    retrieveEvent: vi.fn(async () => e.event),
    retrieveIntent: vi.fn(async () => e.intent),
    ...patch,
  };
}
const command = (e: any) => ({ event_id: e.event.id, reason });
async function call(
  id: string,
  who = "requester",
  body: any = command(served),
) {
  const r = await fetch(
    url + "/api/v1/admin/advert-payments/" + id + "/reconcile-creation",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(who === "guest"
          ? {}
          : {
              authorization:
                "Bearer " + (who === "aal1" ? aal1 : f.people[who].token),
            }),
      },
      body: JSON.stringify(body),
    },
  );
  return {
    status: r.status,
    data: await r.json(),
    cache: r.headers.get("cache-control"),
  };
}
beforeAll(async () => {
  f = await createRefundFixture();
  aal1 = await enrollFinanceRequester(f);
  await setRequesterFinance(f, true);
  const app = express();
  app.use(express.json());
  app.use(identify);
  advertCreationRecoveryRoutes(app, {
    accountId: platform,
    async verifyAccount() {},
    async retrieveEvent() {
      return served.event;
    },
    async retrieveIntent() {
      return served.intent;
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
  const key = rateLimitKey(
    process.env.RATE_LIMIT_SECRET!,
    "advert-creation-recovery:v1",
    f.people.admin.id,
  );
  const b = await one(
    pool,
    "select hits,greatest(0,ceil(extract(epoch from expires_at-clock_timestamp())))::int seconds from private.rate_limit_buckets where key_hash=$1",
    [key],
  );
  if (b?.hits >= 8 && b.seconds > 0)
    await new Promise((r) => setTimeout(r, (b.seconds + 1) * 1000));
}, 65000);
afterEach(() => vi.unstubAllEnvs());
afterAll(async () => {
  if (server) await new Promise<void>((r) => server.close(() => r()));
  if (f) {
    const receipts = await rows(
      pool,
      "delete from private.advert_creation_reconciliations where order_id in(select id from private.advert_payment_orders where job_id=any($1::uuid[])) returning id",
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
      "delete from public.payments where job_id=any($1::uuid[]) and kind='advert'",
      [f.jobs],
    );
    const resources = [...receipts, ...events, ...orders].map((x) => x.id);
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
it("requires explicit sandbox activation and refuses live credentials", () => {
  vi.stubEnv("STRIPE_ADVERT_CREATION_RECOVERY_ENABLED", "false");
  expect(advertCreationRecoveryConfigured()).toBe(false);
  expect(() => new StripeAdvertCreationProvider()).toThrow(/not configured/);
  vi.stubEnv("STRIPE_ADVERT_CREATION_RECOVERY_ENABLED", "true");
  vi.stubEnv("PAYMENT_PROVIDER", "stripe_test");
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_live_forbidden");
  expect(advertCreationRecoveryConfigured()).toBe(false);
});
it("lets a current finance operator review their own original order and removes finance fields after revocation", async () => {
  const a = await unbound("requester");
  expect(await advertOrderDetail(actor("requester"), a.id)).toMatchObject({
    is_payer: true,
    finance: true,
    provider_object_id: null,
  });
  await setRequesterFinance(f, false);
  try {
    const own = await advertOrderDetail(actor("requester"), a.id);
    expect(own).toMatchObject({ is_payer: true, finance: false });
    expect(own).not.toHaveProperty("provider_object_id");
    expect(own).not.toHaveProperty("creation_reconciliation");
  } finally {
    await setRequesterFinance(f, true);
  }
});
it("uses authenticated SDK GETs only, binds once and captures current-finance email", async () => {
  const a = await unbound(),
    e = evidence(a),
    calls: any[] = [];
  vi.stubEnv("STRIPE_ADVERT_CREATION_RECOVERY_ENABLED", "true");
  vi.stubEnv("PAYMENT_PROVIDER", "stripe_test");
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_offline_creation");
  vi.stubEnv("STRIPE_ACCOUNT_ID", platform);
  expect(await advertOrderDetail(actor(), a.id)).toMatchObject({
    finance: true,
    creation_recovery_available: true,
    creation_reconciliation: null,
  });
  const payerBefore = await advertOrderDetail(actor("practitioner"), a.id);
  expect(payerBefore).not.toHaveProperty("creation_recovery_available");
  expect(payerBefore).not.toHaveProperty("creation_reconciliation");
  const sdk = new StripeAdvertCreationProvider(
    Stripe.createFetchHttpClient(async (url: any, init: any) => {
      const u = new URL(url);
      calls.push({
        method: init.method,
        path: u.pathname,
        headers: init.headers,
      });
      return new Response(
        JSON.stringify(
          u.pathname === "/v1/account"
            ? { id: platform }
            : u.pathname.startsWith("/v1/events/")
              ? e.event
              : e.intent,
        ),
        { headers: { "content-type": "application/json" } },
      );
    }),
  );
  const r = await reconcileAdvertCreation(actor(), a.id, command(e), sdk);
  expect(calls.map((c) => [c.method, c.path])).toEqual([
    ["GET", "/v1/account"],
    ["GET", "/v1/events/" + e.event.id],
    ["GET", "/v1/payment_intents/" + e.intent.id],
  ]);
  expect(JSON.stringify(calls)).not.toContain("Stripe-Account");
  const saved = await one(
    pool,
    "select * from private.advert_creation_reconciliations where id=$1",
    [r.receipt_id],
  );
  expect(saved).toMatchObject({
    order_id: a.id,
    object_id: e.intent.id,
    provider_event_id: e.event.id,
    actor_id: f.people.admin.id,
  });
  expect(JSON.stringify(saved)).not.toContain("NEVER_STORE");
  const financeDetail = await advertOrderDetail(actor("requester"), a.id);
  expect(financeDetail).toMatchObject({
    finance: true,
    creation_recovery_available: false,
    creation_reconciliation: {
      id: r.receipt_id,
      provider_event_id: e.event.id,
      provider_request_id: e.event.request.id,
      reason,
    },
  });
  expect(financeDetail.creation_reconciliation).not.toHaveProperty(
    "auth_session_id",
  );
  expect(
    await advertOrderDetail(actor("practitioner"), a.id),
  ).not.toHaveProperty("creation_reconciliation");
  expect(
    await one(
      pool,
      "select provider_object_id,status,captured_at from private.advert_payment_orders where id=$1",
      [a.id],
    ),
  ).toEqual({
    provider_object_id: e.intent.id,
    status: "pending",
    captured_at: null,
  });
  expect(
    (await one(pool, "select status from public.jobs where id=$1", [a.job_id]))
      .status,
  ).toBe("awaiting_payment");
  expect(
    await rows(
      pool,
      "select id from public.payments where job_id=$1 and kind='advert'",
      [a.job_id],
    ),
  ).toHaveLength(0);
  const notice = await one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='finance.advert_creation_reconciled'",
    [r.receipt_id],
  );
  const capture = await waitForNotificationCapture(
    notice.id,
    f.people.requester.id,
  );
  expect(capture.delivery.href).toBe("/advert-payments/" + a.id);
  expect(capture.delivery.body).toContain("No new payment");
  await assertFinanceNoticeAccess(f, notice.id, capture.delivery, true);
  await setRequesterFinance(f, false);
  try {
    await expect(
      advertOrderDetail(actor("requester"), a.id),
    ).rejects.toMatchObject({ status: 404 });
    await assertFinanceNoticeAccess(f, notice.id, capture.delivery, false);
  } finally {
    await setRequesterFinance(f, true);
  }
  const again = provider(e);
  expect(
    await reconcileAdvertCreation(actor(), a.id, command(e), again),
  ).toEqual(r);
  expect(again.verifyAccount).not.toHaveBeenCalled();
  expect(
    await rows(
      pool,
      "select id from private.outbox where resource_id=$1 and event_type='finance.advert_creation_reconciled'",
      [r.receipt_id],
    ),
  ).toHaveLength(1);
}, 30000);
it.each([
  "missing_key",
  "wrong_key",
  "missing_request",
  "wrong_type",
  "live",
  "connect",
  "wrong_account_context",
  "wrong_event_id",
  "amount",
  "currency",
  "order",
  "job",
  "too_old",
  "too_late",
])(
  "rejects %s creation evidence without retrieving or binding a payment",
  async (kind) => {
    const a = await unbound(),
      e = evidence(a),
      input = command(e),
      p = provider(e);
    if (kind === "missing_key") delete e.event.request.idempotency_key;
    if (kind === "wrong_key")
      e.event.request.idempotency_key =
        "pitchside:advert-intent:" + randomUUID();
    if (kind === "missing_request") e.event.request = null;
    if (kind === "wrong_type") e.event.type = "payment_intent.succeeded";
    if (kind === "live") e.event.livemode = true;
    if (kind === "connect") e.event.account = "acct_other";
    if (kind === "wrong_account_context") e.event.context = "acct_other";
    if (kind === "wrong_event_id") e.event.id = "evt_other";
    if (kind === "amount") e.event.data.object.amount++;
    if (kind === "currency") e.event.data.object.currency = "usd";
    if (kind === "order")
      e.event.data.object.metadata.advert_order_id = randomUUID();
    if (kind === "job") e.event.data.object.metadata.job_id = randomUUID();
    if (kind === "too_old") e.event.created -= 301;
    if (kind === "too_late") e.event.created += 23 * 3600 + 301;
    await expect(
      reconcileAdvertCreation(actor(), a.id, input, p),
    ).rejects.toMatchObject({ status: 409 });
    expect(p.retrieveIntent).not.toHaveBeenCalled();
    expect(
      (
        await one(
          pool,
          "select provider_object_id from private.advert_payment_orders where id=$1",
          [a.id],
        )
      ).provider_object_id,
    ).toBeNull();
  },
);
it("rejects a current intent that differs from its original creation evidence", async () => {
  const a = await unbound(),
    e = evidence(a);
  e.intent.metadata.job_id = randomUUID();
  await expect(
    reconcileAdvertCreation(actor(), a.id, command(e), provider(e)),
  ).rejects.toMatchObject({ status: 409 });
  expect(
    await rows(
      pool,
      "select id from private.advert_creation_reconciliations where order_id=$1",
      [a.id],
    ),
  ).toHaveLength(0);
});
it("serializes concurrent reconciliation into one mapping, receipt and notification", async () => {
  const a = await unbound(),
    e = evidence(a),
    p = provider(e);
  const results = await Promise.all([
    reconcileAdvertCreation(actor(), a.id, command(e), p),
    reconcileAdvertCreation(actor(), a.id, command(e), p),
  ]);
  expect(results[0]).toEqual(results[1]);
  expect(
    await rows(
      pool,
      "select id from private.advert_creation_reconciliations where order_id=$1",
      [a.id],
    ),
  ).toHaveLength(1);
  expect(
    await rows(
      pool,
      "select id from private.outbox where resource_id=$1 and event_type='finance.advert_creation_reconciled'",
      [results[0].receipt_id],
    ),
  ).toHaveLength(1);
});
it("refuses active creation leases and absent or invalid current finance sessions before provider reads", async () => {
  const a = await unbound(),
    e = evidence(a),
    p = provider(e);
  await expect(
    reconcileAdvertCreation(
      { ...actor(), auth_session_id: undefined },
      a.id,
      command(e),
      p,
    ),
  ).rejects.toMatchObject({ status: 403 });
  await expect(
    reconcileAdvertCreation(
      { ...actor(), auth_session_id: randomUUID() },
      a.id,
      command(e),
      p,
    ),
  ).rejects.toMatchObject({ status: 403 });
  await pool.query(
    "update private.advert_payment_orders set claim_token=$2,lease_until=clock_timestamp()+interval '60 seconds' where id=$1",
    [a.id, randomUUID()],
  );
  await expect(
    reconcileAdvertCreation(actor(), a.id, command(e), p),
  ).rejects.toMatchObject({ status: 409 });
  expect(p.verifyAccount).not.toHaveBeenCalled();
});
it.each(["verify", "event", "intent"])(
  "rechecks revoked finance access after the %s provider wait",
  async (stage) => {
    const a = await unbound(),
      e = evidence(a),
      p = provider(e);
    if (stage === "verify")
      p.verifyAccount = vi.fn(async () => {
        await setRequesterFinance(f, false);
      });
    if (stage === "event")
      p.retrieveEvent = vi.fn(async () => {
        await setRequesterFinance(f, false);
        return e.event;
      });
    if (stage === "intent")
      p.retrieveIntent = vi.fn(async () => {
        await setRequesterFinance(f, false);
        return e.intent;
      });
    try {
      await expect(
        reconcileAdvertCreation(actor("requester"), a.id, command(e), p),
      ).rejects.toMatchObject({ status: 403 });
      expect(
        (
          await one(
            pool,
            "select provider_object_id from private.advert_payment_orders where id=$1",
            [a.id],
          )
        ).provider_object_id,
      ).toBeNull();
      expect(
        await rows(
          pool,
          "select id from private.advert_creation_reconciliations where order_id=$1",
          [a.id],
        ),
      ).toHaveLength(0);
      if (stage === "verify") expect(p.retrieveEvent).not.toHaveBeenCalled();
      if (stage !== "intent") expect(p.retrieveIntent).not.toHaveBeenCalled();
    } finally {
      await setRequesterFinance(f, true);
    }
  },
);
it("preserves existing review holds and cannot publish from a recovered provider success", async () => {
  const a = await unbound(),
    e = evidence(a);
  await pool.query(
    "update private.advert_payment_orders set status='review_required',review_reason='idempotency_window_expired' where id=$1",
    [a.id],
  );
  e.intent.status = "succeeded";
  e.intent.amount_received = a.amount;
  await reconcileAdvertCreation(actor(), a.id, command(e), provider(e));
  expect(
    await one(
      pool,
      "select status,review_reason,captured_at from private.advert_payment_orders where id=$1",
      [a.id],
    ),
  ).toEqual({
    status: "review_required",
    review_reason: "idempotency_window_expired",
    captured_at: null,
  });
  const paymentEvent = {
    ...e.event,
    id: e.event.id + "_success",
    type: "payment_intent.succeeded",
    data: { object: e.intent },
  };
  const stored = await transaction((db) =>
    storeAdvertEvent(db, projectAdvertEvent(paymentEvent), platform, "webhook"),
  );
  await processAdvertEvent(stored.id);
  expect(
    await one(
      pool,
      "select status,review_reason from private.advert_payment_orders where id=$1",
      [a.id],
    ),
  ).toEqual({ status: "review_required", review_reason: "late_capture" });
  expect(
    (await one(pool, "select status from public.jobs where id=$1", [a.job_id]))
      .status,
  ).toBe("awaiting_payment");
});
it("lets already pending signed capture settle after recovering its missing mapping", async () => {
  const a = await unbound(),
    e = evidence(a),
    paymentEvent = {
      ...e.event,
      id: e.event.id + "_capture",
      type: "payment_intent.succeeded",
      data: {
        object: { ...e.intent, status: "succeeded", amount_received: a.amount },
      },
    };
  const stored = await transaction((db) =>
    storeAdvertEvent(db, projectAdvertEvent(paymentEvent), platform, "webhook"),
  );
  await processAdvertEvent(stored.id);
  expect(
    (
      await one(
        pool,
        "select error from private.advert_provider_events where id=$1",
        [stored.id],
      )
    ).error,
  ).toBe("missing_binding");
  await reconcileAdvertCreation(actor(), a.id, command(e), provider(e));
  await pool.query(
    "update private.advert_provider_events set next_attempt_at=clock_timestamp() where id=$1",
    [stored.id],
  );
  await processAdvertEvent(stored.id);
  expect(
    (
      await one(
        pool,
        "select status from private.advert_payment_orders where id=$1",
        [a.id],
      )
    ).status,
  ).toBe("published");
  const notice = await one(
    pool,
    "select id from private.outbox where resource_id=$1 and event_type='advert.payment_succeeded'",
    [a.id],
  );
  expect(
    (await waitForNotificationCapture(notice.id, a.payer_id)).delivery.href,
  ).toBe("/advert-payments/" + a.id);
});
it("allows only current MFA finance through the mounted endpoint and rejects caller-provided payment data", async () => {
  const a = await unbound();
  served = evidence(a);
  for (const who of ["guest", "practitioner", "aal1"])
    expect((await call(a.id, who)).status).toBeGreaterThanOrEqual(400);
  expect(
    (
      await call(a.id, "requester", {
        ...command(served),
        provider_object_id: served.intent.id,
      })
    ).status,
  ).toBe(400);
  const r = await call(a.id);
  expect(r.status).toBe(200);
  expect(r.cache).toBe("no-store");
  expect(r.data.provider_object_id).toBe(served.intent.id);
});
it("enforces immutable, account-bound creation receipts and denies browser/runtime tampering", async () => {
  const a = await unbound(),
    e = evidence(a),
    r = await reconcileAdvertCreation(actor(), a.id, command(e), provider(e));
  await expect(
    runtime.query(
      "update private.advert_creation_reconciliations set reason=$2 where id=$1",
      [r.receipt_id, "Tampered evidence reason"],
    ),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    runtime.query(
      "delete from private.advert_creation_reconciliations where id=$1",
      [r.receipt_id],
    ),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    pool.query(
      "update private.advert_creation_reconciliations set object_id=$2 where id=$1",
      [r.receipt_id, "pi_tamper"],
    ),
  ).rejects.toMatchObject({ code: "42501" });
  for (const role of ["anon", "authenticated"]) {
    const db = await pool.connect();
    try {
      await db.query("begin");
      await db.query(`set local role ${role}`);
      await expect(
        db.query("select * from private.advert_creation_reconciliations"),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await db.query("rollback");
      db.release();
    }
  }
});
it("sanitizes failed provider reads without changing the original order", async () => {
  const a = await unbound(),
    e = evidence(a),
    p = provider(e, {
      retrieveIntent: vi.fn(async () => {
        throw Error("SECRET_PROVIDER_PAYLOAD");
      }),
    });
  await expect(
    reconcileAdvertCreation(actor(), a.id, command(e), p),
  ).rejects.toMatchObject({
    status: 503,
    message: "Original payment could not be retrieved. No mapping was changed.",
  });
  expect(
    (
      await one(
        pool,
        "select provider_object_id from private.advert_payment_orders where id=$1",
        [a.id],
      )
    ).provider_object_id,
  ).toBeNull();
});
