import {
  beforeAll,
  afterAll,
  afterEach,
  beforeEach,
  it,
  expect,
  vi,
} from "vitest";
import { randomUUID } from "node:crypto";
import express from "express";
import type { Server } from "node:http";
import Stripe from "stripe";
import { pool, one, rows } from "../apps/api/src/db.ts";
import { identify, authAdmin } from "../apps/api/src/auth.ts";
import { prepareAdvertOrder } from "../apps/api/src/payments/advert-orders.ts";
import { receiveAdvertEvent } from "../apps/api/src/payments/advert-webhook.ts";
import { processAdvertEvent } from "../apps/api/src/payments/advert-events.ts";
import {
  recoverAdvertEvent,
  advertRecoveryConfigured,
  advertRecoveryRoutes,
  StripeAdvertRecoveryProvider,
} from "../apps/api/src/payments/advert-recovery.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import {
  enrollFinanceRequester,
  setRequesterFinance,
  removeRequesterStaffFixture,
} from "./helpers/delegated-finance-fixture.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { rateLimitKey } from "../apps/api/src/rate-limit.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";

const platform = "acct_advert_recovery",
  reason = "Recover missed local webhook evidence",
  runtime = runtimePool();
let f: RefundFixture, aal1: string, server: Server, url: string, served: any;
const actor = (who = "admin") => ({
  ...f.people[who],
  auth_session_id: JSON.parse(
    Buffer.from(f.people[who].token.split(".")[1], "base64url").toString(),
  ).session_id,
  mfa_verified: who !== "practitioner",
  staff_permissions: who === "requester" ? ["finance"] : [],
});
async function prepared(unbound = false) {
  const j = await one(
    pool,
    "insert into public.jobs(owner_id,payer_id,title,sport,county,venue,starts_at,arrival_at,ends_at,cover_type,status) values($1,$1,'Recovery advert QA','Rugby','Dublin','Synthetic ground',now()+interval '60 days',now()+interval '60 days',now()+interval '120 days','seasonal','awaiting_payment') returning *",
    [f.people.practitioner.id],
  );
  f.jobs.push(j.id);
  const preparation = prepareAdvertOrder(
    actor("practitioner"),
    j.id,
    { expected_cycle: 0, expected_version: 1 },
    {
      accountId: platform,
      verifyAccount: async () => {},
      retrieveIntent: async () => {
        throw Error("Unused");
      },
      createIntent: async (a) => {
        if (unbound) throw Error("Synthetic ambiguous creation timeout");
        return {
          id: "pi_recover_" + a.id.replaceAll("-", ""),
          livemode: false,
          amount: a.amount,
          currency: a.currency,
          status: "requires_payment_method",
          metadata: { advert_order_id: a.id, job_id: a.job_id },
          client_secret:
            "pi_recover_" + a.id.replaceAll("-", "") + "_secret_TEST",
        };
      },
    },
  );
  if (unbound) {
    await expect(preparation).rejects.toHaveProperty("status", 503);
    return one(
      pool,
      "select * from private.advert_payment_orders where job_id=$1",
      [j.id],
    );
  }
  const result = await preparation;
  return one(pool, "select * from private.advert_payment_orders where id=$1", [
    result.order_id,
  ]);
}
function event(a: any, patch: any = {}) {
  return {
    id: "evt_recover_" + randomUUID().replaceAll("-", ""),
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
        metadata: {
          advert_order_id: a.id,
          job_id: a.job_id,
          private: "DO_NOT_STORE",
        },
        client_secret: "DO_NOT_STORE",
        billing_details: { email: "DO_NOT_STORE" },
        ...patch,
      },
    },
  } as any;
}
function provider(e: any, patch: any = {}) {
  return {
    accountId: platform,
    verifyAccount: vi.fn(async () => {}),
    retrieveEvent: vi.fn(async () => e),
    ...patch,
  };
}
const command = (e: any) => ({ event_id: e.id, reason });
async function signed(e: any) {
  const payload = JSON.stringify(e),
    secret = "whsec_recovery_local";
  await receiveAdvertEvent(
    Buffer.from(payload),
    Stripe.webhooks.generateTestHeaderString({ payload, secret }),
    secret,
    platform,
  );
  return one(
    pool,
    "select * from private.advert_provider_events where provider_event_id=$1",
    [e.id],
  );
}
async function call(id: string, who = "admin", body: any = command(served)) {
  const response = await fetch(
    url + "/api/v1/admin/advert-payments/" + id + "/recover-event",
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
    status: response.status,
    data: await response.json(),
    cache: response.headers.get("cache-control"),
  };
}
beforeAll(async () => {
  f = await createRefundFixture();
  aal1 = await enrollFinanceRequester(f);
  await setRequesterFinance(f, true);
  const app = express();
  app.use(express.json());
  app.use(identify);
  advertRecoveryRoutes(app, {
    accountId: platform,
    verifyAccount: async () => {},
    retrieveEvent: async () => served,
  });
  app.use((e: any, _req: any, res: any, _next: any) =>
    res.status(e.status || 400).json({ error: e.message }),
  );
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", r));
  url = "http://127.0.0.1:" + (server.address() as any).port;
}, 30000);
beforeEach(async () => {
  // Let the real retained account budget expire; never reset counters for tests.
  const key = rateLimitKey(
    process.env.RATE_LIMIT_SECRET!,
    "advert-recovery:v1",
    f.people.admin.id,
  );
  const b = await one(
    pool,
    "select greatest(0,ceil(extract(epoch from expires_at-clock_timestamp())))::int seconds,hits from private.rate_limit_buckets where key_hash=$1",
    [key],
  );
  if (b?.hits >= 8 && b.seconds > 0)
    await new Promise((r) => setTimeout(r, (b.seconds + 1) * 1000));
}, 65000);
afterEach(() => vi.unstubAllEnvs());
afterAll(async () => {
  if (server) await new Promise<void>((r) => server.close(() => r()));
  if (f) {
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
    const resources = [...events, ...orders].map((x) => x.id);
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
it("requires explicit sandbox configuration and never constructs a live provider", () => {
  vi.stubEnv("STRIPE_ADVERT_RECOVERY_ENABLED", "false");
  expect(advertRecoveryConfigured()).toBe(false);
  expect(() => new StripeAdvertRecoveryProvider()).toThrow(/not configured/);
  vi.stubEnv("STRIPE_ADVERT_RECOVERY_ENABLED", "true");
  vi.stubEnv("PAYMENT_PROVIDER", "stripe_test");
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_live_forbidden");
  expect(advertRecoveryConfigured()).toBe(false);
});

it("refuses unbound creation and a missing live session before any provider read", async () => {
  const a = await prepared(true),
    e = event({ ...a, provider_object_id: "pi_unproven" }),
    p = provider(e);
  expect(a.provider_object_id).toBeNull();
  await expect(
    recoverAdvertEvent(actor(), a.id, command(e), p),
  ).rejects.toMatchObject({ status: 409 });
  expect(p.verifyAccount).not.toHaveBeenCalled();
  const bound = await prepared();
  await expect(
    recoverAdvertEvent(
      { ...actor(), auth_session_id: undefined },
      bound.id,
      command(e),
      p,
    ),
  ).rejects.toMatchObject({ status: 403 });
  expect(p.retrieveEvent).not.toHaveBeenCalled();
});
it("uses authenticated SDK reads, imports once and settles with the original payer email", async () => {
  const a = await prepared(),
    e = event(a),
    calls: any[] = [];
  vi.stubEnv("STRIPE_ADVERT_RECOVERY_ENABLED", "true");
  vi.stubEnv("PAYMENT_PROVIDER", "stripe_test");
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_offline_advert_recovery");
  vi.stubEnv("STRIPE_ACCOUNT_ID", platform);
  const sdk = new StripeAdvertRecoveryProvider(
    Stripe.createFetchHttpClient(async (url: any, init: any) => {
      const u = new URL(url);
      calls.push({
        path: u.pathname,
        method: init.method,
        headers: init.headers,
      });
      return new Response(
        JSON.stringify(
          u.pathname === "/v1/account"
            ? { id: platform, object: "account" }
            : e,
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }),
  );
  const r = await recoverAdvertEvent(actor(), a.id, command(e), sdk);
  expect(calls.map((x) => [x.method, x.path])).toEqual([
    ["GET", "/v1/account"],
    ["GET", "/v1/events/" + e.id],
  ]);
  expect(JSON.stringify(calls)).not.toContain("Stripe-Account");
  let row = await one(
    pool,
    "select * from private.advert_provider_events where id=$1",
    [r.receipt_id],
  );
  expect(row.first_source).toBe("provider_api");
  expect(row.api_recovered_at).toBeTruthy();
  expect(row.webhook_received_at).toBeNull();
  expect(JSON.stringify(row)).not.toContain("DO_NOT_STORE");
  await processAdvertEvent(row.id);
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
  await signed(e);
  await recoverAdvertEvent(actor(), a.id, command(e), provider(e));
  row = await one(
    pool,
    "select * from private.advert_provider_events where id=$1",
    [r.receipt_id],
  );
  expect(row.first_source).toBe("provider_api");
  expect(row.webhook_received_at).toBeTruthy();
  expect(
    await rows(
      pool,
      "select * from public.payments where job_id=$1 and kind='advert'",
      [a.job_id],
    ),
  ).toHaveLength(1);
});
it("allows delegated MFA finance through the mounted route and denies guest, owner and AAL1", async () => {
  const a = await prepared();
  served = event(a);
  for (const [who, status] of [
    ["guest", 401],
    ["practitioner", 403],
    ["aal1", 403],
  ] as const)
    expect((await call(a.id, who)).status).toBe(status);
  const response = await call(a.id, "requester");
  expect(response.status, JSON.stringify(response.data)).toBe(200);
  expect(response.cache).toBe("no-store");
  expect(response.data.receipt_id).toBeTruthy();
  const bad = await call(a.id, "admin", {
    ...command(served),
    platform_id: "acct_browser",
  });
  expect(bad.status).toBe(400);
});
it.each([
  ["amount", { amount: 4999 }],
  ["currency", { currency: "usd" }],
  ["intent", { id: "pi_other" }],
  [
    "metadata",
    { metadata: { advert_order_id: randomUUID(), job_id: randomUUID() } },
  ],
  ["status", { status: "processing" }],
  ["capture", { amount_received: 1 }],
])(
  "rejects a mismatched %s without importing evidence",
  async (_label, patch) => {
    const a = await prepared(),
      e = event(a, patch);
    await expect(
      recoverAdvertEvent(actor(), a.id, command(e), provider(e)),
    ).rejects.toMatchObject({ status: 409 });
    expect(
      await one(
        pool,
        "select 1 from private.advert_provider_events where provider_event_id=$1",
        [e.id],
      ),
    ).toBeUndefined();
  },
);
it("rejects another event, live/Connect envelopes and an account mismatch", async () => {
  const a = await prepared(),
    e = event(a),
    p = provider(e, { accountId: "acct_wrong" });
  await expect(
    recoverAdvertEvent(actor(), a.id, command(e), p),
  ).rejects.toMatchObject({ status: 409 });
  expect(p.retrieveEvent).not.toHaveBeenCalled();
  for (const patch of [
    { id: "evt_other" },
    { livemode: true },
    { account: "acct_connected" },
  ])
    await expect(
      recoverAdvertEvent(
        actor(),
        a.id,
        command(e),
        provider({ ...e, ...patch }),
      ),
    ).rejects.toHaveProperty("status");
});
it("rechecks revoked finance access after account verification before event retrieval", async () => {
  const a = await prepared(),
    e = event(a),
    p = provider(e, {
      verifyAccount: async () => setRequesterFinance(f, false),
    });
  try {
    await expect(
      recoverAdvertEvent(actor("requester"), a.id, command(e), p),
    ).rejects.toMatchObject({ status: 403 });
    expect(p.retrieveEvent).not.toHaveBeenCalled();
  } finally {
    await setRequesterFinance(f, true);
  }
});
it("rolls back the event and final audit if finance is revoked during retrieval", async () => {
  const a = await prepared(),
    e = event(a),
    p = provider(e, {
      retrieveEvent: async () => {
        await setRequesterFinance(f, false);
        return e;
      },
    });
  try {
    await expect(
      recoverAdvertEvent(actor("requester"), a.id, command(e), p),
    ).rejects.toMatchObject({ status: 403 });
    expect(
      await one(
        pool,
        "select 1 from private.advert_provider_events where provider_event_id=$1",
        [e.id],
      ),
    ).toBeUndefined();
    expect(
      await one(
        pool,
        "select 1 from private.audit where resource_id=$1 and event='advert.recovery_received'",
        [a.id],
      ),
    ).toBeUndefined();
  } finally {
    await setRequesterFinance(f, true);
  }
});
it("retains review holds and rejects changed duplicate evidence", async () => {
  const a = await prepared(),
    e = event(a);
  await pool.query("update public.jobs set status='closed' where id=$1", [
    a.job_id,
  ]);
  const row = await signed(e);
  await processAdvertEvent(row.id);
  const r = await recoverAdvertEvent(actor(), a.id, command(e), provider(e));
  expect(r.status).toBe("review");
  expect(
    await one(
      pool,
      "select published_at,review_reason from private.advert_payment_orders where id=$1",
      [a.id],
    ),
  ).toMatchObject({ published_at: null, review_reason: "late_capture" });
  const changed = { ...e, created: e.created + 1 };
  await expect(
    recoverAdvertEvent(actor(), a.id, command(changed), provider(changed)),
  ).rejects.toMatchObject({ status: 409 });
});
it("keeps provenance immutable under the actual restricted runtime and denies browser table reads", async () => {
  const a = await prepared(),
    e = event(a),
    r = await recoverAdvertEvent(actor(), a.id, command(e), provider(e));
  await expect(
    runtime.query(
      "update private.advert_provider_events set first_source='webhook' where id=$1",
      [r.receipt_id],
    ),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    runtime.query(
      "update private.advert_provider_events set api_recovered_at=clock_timestamp() where id=$1",
      [r.receipt_id],
    ),
  ).rejects.toMatchObject({ code: "42501" });
  const grants = await one(
    pool,
    "select has_table_privilege('anon','private.advert_provider_events','select') anon,has_table_privilege('authenticated','private.advert_provider_events','select') authenticated",
  );
  expect(grants).toEqual({ anon: false, authenticated: false });
});
it("sanitizes provider errors without writing event data", async () => {
  const a = await prepared(),
    e = event(a);
  await expect(
    recoverAdvertEvent(
      actor(),
      a.id,
      command(e),
      provider(e, {
        retrieveEvent: async () => {
          throw Error("DO_NOT_EXPOSE_SECRET");
        },
      }),
    ),
  ).rejects.toMatchObject({
    status: 503,
    message: "Provider event retrieval failed. No event was imported.",
  });
  expect(
    await one(
      pool,
      "select 1 from private.advert_provider_events where provider_event_id=$1",
      [e.id],
    ),
  ).toBeUndefined();
});
it("rejects a session revoked during retrieval before importing or exposing a receipt", async () => {
  const a = await prepared(),
    e = event(a);
  await expect(
    recoverAdvertEvent(
      actor("requester"),
      a.id,
      command(e),
      provider(e, {
        retrieveEvent: async () => {
          const r = await authAdmin.auth.admin.signOut(
            f.people.requester.token,
            "local",
          );
          if (r.error) throw r.error;
          return e;
        },
      }),
    ),
  ).rejects.toMatchObject({ status: 403 });
  expect(
    await one(
      pool,
      "select 1 from private.advert_provider_events where provider_event_id=$1",
      [e.id],
    ),
  ).toBeUndefined();
});

it("serializes concurrent duplicate imports without repeating settlement", async () => {
  const a = await prepared(),
    e = event(a),
    p = provider(e);
  const results = await Promise.all([
    recoverAdvertEvent(actor(), a.id, command(e), p),
    recoverAdvertEvent(actor(), a.id, command(e), p),
  ]);
  expect(results[0].receipt_id).toBe(results[1].receipt_id);
  await Promise.all(results.map((r) => processAdvertEvent(r.receipt_id)));
  expect(
    await rows(
      pool,
      "select id from public.payments where job_id=$1 and kind='advert'",
      [a.job_id],
    ),
  ).toHaveLength(1);
});

it("enforces the retained per-operator budget before another provider read", async () => {
  const a = await prepared(),
    e = event(a),
    p = provider(e);
  const key = rateLimitKey(
    process.env.RATE_LIMIT_SECRET!,
    "advert-recovery:v1",
    f.people.admin.id,
  );
  const b = await one(
    pool,
    "select case when expires_at>clock_timestamp() then hits else 0 end hits from private.rate_limit_buckets where key_hash=$1",
    [key],
  );
  const available = 10 - (b?.hits || 0);
  for (let i = 0; i < available; i++)
    await recoverAdvertEvent(actor(), a.id, command(e), p);
  const calls = p.retrieveEvent.mock.calls.length;
  await expect(
    recoverAdvertEvent(actor(), a.id, command(e), p),
  ).rejects.toMatchObject({ status: 429 });
  expect(p.retrieveEvent).toHaveBeenCalledTimes(calls);
});
