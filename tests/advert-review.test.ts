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
import { prepareAdvertOrder } from "../apps/api/src/payments/advert-orders.ts";
import {
  projectAdvertEvent,
  storeAdvertEvent,
} from "../apps/api/src/payments/advert-webhook.ts";
import { processAdvertEvent } from "../apps/api/src/payments/advert-events.ts";
import {
  resolveAdvertReview,
  advertReviewRoutes,
  advertReviewConfigured,
  StripeAdvertReviewProvider,
} from "../apps/api/src/payments/advert-review.ts";
import { advertOrderDetail } from "../apps/api/src/payments/advert-history.ts";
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
let f: RefundFixture, aal1: string, server: Server, url: string, served: any;
const platform = "acct_advert_review",
  reason = "Verified current original payment evidence",
  runtime = runtimePool();
const actor = (name = "admin") => ({
  ...f.people[name],
  mfa_verified: true,
  staff_permissions: name === "requester" ? ["finance"] : [],
  auth_session_id: JSON.parse(
    Buffer.from(f.people[name].token.split(".")[1], "base64url").toString(),
  ).session_id,
});
function raw(a: any, type: string, suffix: string): any {
  return {
    id: "evt_review_" + a.id.replaceAll("-", "") + "_" + suffix,
    object: "event",
    type,
    created: Math.floor(Date.now() / 1000),
    livemode: false,
    data: {
      object: {
        id: a.provider_object_id,
        object: "payment_intent",
        livemode: false,
        status: (
          {
            "payment_intent.processing": "processing",
            "payment_intent.requires_action": "requires_action",
            "payment_intent.succeeded": "succeeded",
            "payment_intent.payment_failed": "requires_payment_method",
          } as any
        )[type],
        amount: a.amount,
        amount_received: type === "payment_intent.succeeded" ? a.amount : 0,
        currency: a.currency,
        metadata: { advert_order_id: a.id, job_id: a.job_id },
        client_secret: "NEVER_STORE",
        billing_details: { email: "NEVER_STORE" },
      },
    },
  };
}
async function store(e: any, defer = false) {
  return transaction(async (db) => {
    const saved = await storeAdvertEvent(
      db,
      projectAdvertEvent(e),
      platform,
      "webhook",
    );
    if (defer)
      await db.query(
        "update private.advert_provider_events set next_attempt_at=clock_timestamp()+interval '1 day' where id=$1",
        [saved.id],
      );
    return saved;
  });
}
async function held() {
  const j = await one(
    pool,
    "insert into public.jobs(owner_id,payer_id,title,sport,county,venue,starts_at,arrival_at,ends_at,cover_type,status) values($1,$1,'Review resolution QA','Rugby','Dublin','Synthetic venue',now()+interval '60 days',now()+interval '60 days',now()+interval '120 days','seasonal','awaiting_payment') returning *",
    [f.people.practitioner.id],
  );
  f.jobs.push(j.id);
  const r = await prepareAdvertOrder(
    actor("practitioner"),
    j.id,
    { expected_cycle: 0, expected_version: j.version },
    {
      accountId: platform,
      async verifyAccount() {},
      async retrieveIntent() {
        throw Error("Unused");
      },
      async createIntent(a: any) {
        return {
          id: "pi_review_" + a.id.replaceAll("-", ""),
          livemode: false,
          status: "requires_payment_method",
          amount: a.amount,
          currency: a.currency,
          metadata: { advert_order_id: a.id, job_id: a.job_id },
          client_secret:
            "pi_review_" + a.id.replaceAll("-", "") + "_secret_NEVER_STORE",
        };
      },
    },
  );
  let a = await one(
    pool,
    "select * from private.advert_payment_orders where id=$1",
    [r.order_id],
  );
  const first = raw(a, "payment_intent.processing", "processing"),
    last = raw(a, "payment_intent.requires_action", "action");
  last.created = first.created;
  await processAdvertEvent((await store(first)).id);
  const event = await store(last);
  await processAdvertEvent(event.id);
  a = await one(
    pool,
    "select * from private.advert_payment_orders where id=$1",
    [a.id],
  );
  expect(a.review_reason).toBe("event_order_ambiguous");
  return {
    a,
    event: last,
    intent: structuredClone(last.data.object),
    local: event.id,
  };
}
const provider = (h: any, patch: any = {}) => ({
  accountId: platform,
  verifyAccount: vi.fn(async () => {}),
  retrieveEvent: vi.fn(async () => h.event),
  retrieveIntent: vi.fn(async () => h.intent),
  ...patch,
});
const command = (h: any) => ({
  command_id: randomUUID(),
  expected_revision: h.a.review_version,
  event_id: h.event.id,
  reason,
});
beforeAll(async () => {
  f = await createRefundFixture();
  aal1 = await enrollFinanceRequester(f);
  await setRequesterFinance(f, true);
  const app = express();
  app.use(express.json());
  app.use(identify);
  advertReviewRoutes(app, {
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
  const b = await one(
    pool,
    "select hits,greatest(0,ceil(extract(epoch from expires_at-clock_timestamp())))::int seconds from private.rate_limit_buckets where key_hash=$1",
    [
      rateLimitKey(
        process.env.RATE_LIMIT_SECRET!,
        "advert-review:v1",
        f.people.admin.id,
      ),
    ],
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
      "delete from private.advert_review_resolutions where order_id in(select id from private.advert_payment_orders where job_id=any($1::uuid[])) returning id",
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
it("requires explicit sandbox configuration", () => {
  vi.stubEnv("STRIPE_ADVERT_REVIEW_ENABLED", "false");
  expect(advertReviewConfigured()).toBe(false);
  expect(() => new StripeAdvertReviewProvider()).toThrow("not configured");
});
it("resolves second-precision ambiguity using SDK reads, immutable receipt and current-finance notices", async () => {
  const h = await held(),
    v = command(h),
    calls: any[] = [];
  const old = await one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='finance.reconciliation_mismatch'",
    [h.local],
  );
  const oldCapture = await waitForNotificationCapture(
    old.id,
    f.people.requester.id,
  );
  await assertFinanceNoticeAccess(f, old.id, oldCapture.delivery, true);
  vi.stubEnv("STRIPE_ADVERT_REVIEW_ENABLED", "true");
  vi.stubEnv("PAYMENT_PROVIDER", "stripe_test");
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_offline_review");
  vi.stubEnv("STRIPE_ACCOUNT_ID", platform);
  const sdk = new StripeAdvertReviewProvider(
    Stripe.createFetchHttpClient(async (url: any, init: any) => {
      const p = new URL(url).pathname;
      calls.push([init.method, p]);
      return new Response(
        JSON.stringify(
          p === "/v1/account"
            ? { id: platform }
            : p.startsWith("/v1/events/")
              ? h.event
              : h.intent,
        ),
        { headers: { "content-type": "application/json" } },
      );
    }),
  );
  const r = await resolveAdvertReview(actor(), h.a.id, v, sdk);
  expect(r.outcome).toBe("pending");
  expect(calls).toEqual([
    ["GET", "/v1/account"],
    ["GET", "/v1/events/" + h.event.id],
    ["GET", "/v1/payment_intents/" + h.intent.id],
  ]);
  expect(
    await one(
      pool,
      "select status,review_reason,provider_status,captured_at from private.advert_payment_orders where id=$1",
      [h.a.id],
    ),
  ).toEqual({
    status: "pending",
    review_reason: null,
    provider_status: "requires_action",
    captured_at: null,
  });
  const receipt = await one(
    pool,
    "select * from private.advert_review_resolutions where id=$1",
    [r.receipt_id],
  );
  expect(receipt.reviewed_events).toEqual([
    {
      id: h.local,
      status: "review",
      error: "event_order_ambiguous",
      fingerprint: projectAdvertEvent(h.event).fingerprint,
    },
  ]);
  expect(JSON.stringify(receipt)).not.toContain("NEVER_STORE");
  await assertFinanceNoticeAccess(f, old.id, oldCapture.delivery, false);
  const notice = await one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='finance.advert_review_resolved'",
    [r.receipt_id],
  );
  const capture = await waitForNotificationCapture(
    notice.id,
    f.people.requester.id,
  );
  expect(capture.delivery.href).toBe("/advert-payments/" + h.a.id);
  await assertFinanceNoticeAccess(f, notice.id, capture.delivery, true);
  expect(
    (await advertOrderDetail(actor("requester"), h.a.id)).review_resolutions[0],
  ).toMatchObject({
    id: r.receipt_id,
    outcome: "pending",
    provider_event_id: h.event.id,
  });
  expect(
    await advertOrderDetail(actor("practitioner"), h.a.id),
  ).not.toHaveProperty("review_resolutions");
  await setRequesterFinance(f, false);
  try {
    await assertFinanceNoticeAccess(f, notice.id, capture.delivery, false);
  } finally {
    await setRequesterFinance(f, true);
  }
  const again = provider(h);
  expect(await resolveAdvertReview(actor(), h.a.id, v, again)).toEqual(r);
  expect(again.verifyAccount).not.toHaveBeenCalled();
  await expect(
    resolveAdvertReview(
      actor(),
      h.a.id,
      { ...v, reason: "Different review instruction" },
      again,
    ),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    runtime.query(
      "update private.advert_review_resolutions set reason='Forged revision' where id=$1",
      [r.receipt_id],
    ),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    runtime.query("delete from private.advert_review_resolutions where id=$1", [
      r.receipt_id,
    ]),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    pool.query(
      "update private.advert_review_resolutions set reason='Forged revision' where id=$1",
      [r.receipt_id],
    ),
  ).rejects.toMatchObject({ code: "42501" });
});
it.each([
  "amount",
  "currency",
  "status",
  "id",
  "livemode",
  "metadata",
  "amount_received",
])("rejects current intent mismatch: %s", async (field) => {
  const h = await held();
  (h.intent as any)[field] = (
    {
      amount: 1,
      currency: "usd",
      status: "processing",
      id: "pi_other",
      livemode: true,
      metadata: {},
      amount_received: 1,
    } as any
  )[field];
  await expect(
    resolveAdvertReview(actor(), h.a.id, command(h), provider(h)),
  ).rejects.toMatchObject({ status: 409 });
  expect(
    (
      await one(
        pool,
        "select status from private.advert_payment_orders where id=$1",
        [h.a.id],
      )
    ).status,
  ).toBe("review_required");
});
it.each(["fingerprint", "account", "context", "id"])(
  "rejects changed event before current intent read: %s",
  async (field) => {
    const h = await held();
    if (field === "fingerprint") h.event.data.object.amount = 1;
    else (h.event as any)[field] = field === "id" ? "evt_other" : "acct_other";
    const p = provider(h);
    await expect(
      resolveAdvertReview(
        actor(),
        h.a.id,
        command({
          ...h,
          event: {
            ...h.event,
            id: "evt_review_" + h.a.id.replaceAll("-", "") + "_action",
          },
        }),
        p,
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(p.retrieveIntent).not.toHaveBeenCalled();
  },
);
it("rejects stale revision and a different selected event before provider reads", async () => {
  const h = await held(),
    p = provider(h);
  await expect(
    resolveAdvertReview(
      actor(),
      h.a.id,
      { ...command(h), expected_revision: 0 },
      p,
    ),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    resolveAdvertReview(
      actor(),
      h.a.id,
      { ...command(h), event_id: "evt_not_stored" },
      p,
    ),
  ).rejects.toMatchObject({ status: 409 });
  expect(p.verifyAccount).not.toHaveBeenCalled();
});
it("commits one resolution for concurrent identical commands", async () => {
  const h = await held(),
    v = command(h),
    p = provider(h);
  const [a, b] = await Promise.all([
    resolveAdvertReview(actor(), h.a.id, v, p),
    resolveAdvertReview(actor(), h.a.id, v, p),
  ]);
  expect(a).toEqual(b);
  expect(
    (
      await rows(
        pool,
        "select id from private.advert_review_resolutions where order_id=$1",
        [h.a.id],
      )
    ).length,
  ).toBe(1);
});
it("fences competing commands and order changes across provider waits", async () => {
  const h = await held(),
    v = command(h);
  const p = provider(h, {
    retrieveIntent: async () => {
      await pool.query(
        "update private.advert_payment_orders set updated_at=clock_timestamp() where id=$1",
        [h.a.id],
      );
      return h.intent;
    },
  });
  await expect(
    resolveAdvertReview(actor(), h.a.id, v, p),
  ).rejects.toMatchObject({ status: 409 });
  expect(
    await rows(
      pool,
      "select id from private.advert_review_resolutions where order_id=$1",
      [h.a.id],
    ),
  ).toHaveLength(0);
});
it("fences event insertion across provider waits", async () => {
  const h = await held();
  const p = provider(h, {
    retrieveIntent: async () => {
      const newer = raw(h.a, "payment_intent.processing", "newer");
      newer.created = h.event.created + 1;
      await store(newer, true);
      return h.intent;
    },
  });
  await expect(
    resolveAdvertReview(actor(), h.a.id, command(h), p),
  ).rejects.toMatchObject({ status: 409 });
});
it.each(["verifyAccount", "retrieveEvent", "retrieveIntent"])(
  "rechecks delegated finance after %s wait",
  async (method) => {
    const h = await held();
    const p = provider(h, {
      [method]: async () => {
        await setRequesterFinance(f, false);
        return method === "retrieveEvent"
          ? h.event
          : method === "retrieveIntent"
            ? h.intent
            : undefined;
      },
    });
    try {
      await expect(
        resolveAdvertReview(actor("requester"), h.a.id, command(h), p),
      ).rejects.toMatchObject({ status: 403 });
      expect(
        await rows(
          pool,
          "select id from private.advert_review_resolutions where order_id=$1",
          [h.a.id],
        ),
      ).toHaveLength(0);
    } finally {
      await setRequesterFinance(f, true);
    }
  },
);
it.each(["eligible", "closed", "suspended"])(
  "reprocesses verified capture with current publication eligibility: %s",
  async (condition) => {
    const h = await held(),
      capture = raw(h.a, "payment_intent.succeeded", "capture");
    capture.created = h.event.created + 1;
    await store(capture, true);
    h.event = capture;
    h.intent = structuredClone(capture.data.object);
    if (condition === "closed")
      await pool.query("update public.jobs set status='closed' where id=$1", [
        h.a.job_id,
      ]);
    if (condition === "suspended")
      await pool.query(
        "update public.profiles set verification_status='suspended' where id=$1",
        [h.a.payer_id],
      );
    try {
      const r = await resolveAdvertReview(
        actor(),
        h.a.id,
        command(h),
        provider(h),
      );
      expect(r.outcome).toBe(
        condition === "eligible" ? "published" : "review_required",
      );
      const a = await one(
        pool,
        "select * from private.advert_payment_orders where id=$1",
        [h.a.id],
      );
      expect(a.captured_at).toBeTruthy();
      expect(!!a.published_at).toBe(condition === "eligible");
      expect(
        await rows(
          pool,
          "select id from public.payments where job_id=$1 and kind='advert'",
          [h.a.job_id],
        ),
      ).toHaveLength(1);
      if (condition !== "eligible")
        expect(a.review_reason).toBe("late_capture");
    } finally {
      if (condition === "suspended")
        await pool.query(
          "update public.profiles set verification_status='verified' where id=$1",
          [h.a.payer_id],
        );
    }
  },
);
it("rejects identity holds and active checkout leases without provider work", async () => {
  const h = await held(),
    p = provider(h);
  await pool.query(
    "update private.advert_payment_orders set review_reason='event_mismatch' where id=$1",
    [h.a.id],
  );
  await expect(
    resolveAdvertReview(actor(), h.a.id, command(h), p),
  ).rejects.toMatchObject({ status: 409 });
  await pool.query(
    "update private.advert_payment_orders set review_reason='event_order_ambiguous',claim_token=$2,lease_until=clock_timestamp()+interval '1 minute' where id=$1",
    [h.a.id, randomUUID()],
  );
  await expect(
    resolveAdvertReview(actor(), h.a.id, command(h), p),
  ).rejects.toMatchObject({ status: 409 });
  expect(p.verifyAccount).not.toHaveBeenCalled();
});
it("uses mounted current-MFA route and strict command payload", async () => {
  served = await held();
  const v = command(served);
  async function call(who: string, body: any = v) {
    const r = await fetch(
      url + "/api/v1/admin/advert-payments/" + served.a.id + "/resolve-review",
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
      cache: r.headers.get("cache-control"),
      data: await r.json(),
    };
  }
  expect((await call("guest")).status).toBe(401);
  expect((await call("practitioner")).status).toBe(403);
  expect((await call("aal1")).status).toBe(403);
  expect((await call("requester", { ...v, force_publish: true })).status).toBe(
    400,
  );
  expect(await call("requester")).toMatchObject({
    status: 200,
    cache: "no-store",
    data: { outcome: "pending" },
  });
});
it("sanitizes provider read failure without clearing the hold", async () => {
  const h = await held();
  await expect(
    resolveAdvertReview(
      actor(),
      h.a.id,
      command(h),
      provider(h, {
        retrieveIntent: async () => {
          throw Error("NEVER_STORE");
        },
      }),
    ),
  ).rejects.toMatchObject({
    status: 503,
    message:
      "Current payment could not be retrieved. The review hold is unchanged.",
  });
});
