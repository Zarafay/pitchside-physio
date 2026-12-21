import { waitForActorBudget } from "./helpers/actor-budget.ts";
import { identify } from "../apps/api/src/auth.ts";
import {
  recoverAdvertRefundEvent,
  advertRefundRecoveryConfigured,
  StripeAdvertRefundRecoveryProvider,
  advertRefundRecoveryRoutes,
} from "../apps/api/src/payments/advert-refund-recovery.ts";
import {
  enrollFinanceRequester,
  setRequesterFinance,
  removeRequesterStaffFixture,
} from "./helpers/delegated-finance-fixture.ts";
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
import { prepareAdvertOrder } from "../apps/api/src/payments/advert-orders.ts";
import {
  projectAdvertEvent,
  storeAdvertEvent,
} from "../apps/api/src/payments/advert-webhook.ts";
import { processAdvertEvent } from "../apps/api/src/payments/advert-events.ts";
import {
  requestAdvertRefund,
  advertRefundSummary,
} from "../apps/api/src/payments/advert-refund-instructions.ts";
import { executeAdvertRefund } from "../apps/api/src/payments/advert-refund-execution.ts";
import type { AdvertRefundProvider } from "../apps/api/src/payments/advert-refund-provider.ts";
import {
  advertRefundWebhookRoutes,
  receiveAdvertRefundEvent,
  processAdvertRefundEvent,
  processAdvertRefundEvents,
} from "../apps/api/src/payments/advert-refund-events.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { rateLimitKey } from "../apps/api/src/rate-limit.ts";
const secret = "whsec_local_advert_refund_events",
  platform = "acct_refund_webhook",
  stripe = new Stripe("sk_test_offline_refund_webhook");
const runtime = runtimePool(),
  events: string[] = [],
  closures: string[] = [],
  resources: string[] = [];
let f: RefundFixture, server: Server, url: string, aal1: string, served: any;
const actor = (who = "admin") => ({
  ...f.people[who],
  mfa_verified: who !== "practitioner",
  staff_permissions: who === "requester" ? ["finance"] : [],
  auth_session_id: JSON.parse(
    Buffer.from(f.people[who].token.split(".")[1], "base64url").toString(),
  ).session_id,
});
async function prepared(capture = true, closed = false, who = "practitioner") {
  const u = actor(who);
  const j = await one(
    pool,
    "insert into public.jobs(owner_id,payer_id,title,sport,county,venue,starts_at,arrival_at,ends_at,cover_type,status) values($1,$1,'Advert refund execution QA','Rugby','Dublin','Synthetic venue',now()+interval '60 days',now()+interval '60 days',now()+interval '120 days','seasonal','awaiting_payment') returning *",
    [u.id],
  );
  f.jobs.push(j.id);
  const r = await prepareAdvertOrder(
    u,
    j.id,
    { expected_cycle: 0, expected_version: j.version },
    {
      accountId: "acct_refund_webhook",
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

class Provider implements AdvertRefundProvider {
  accountId = "acct_refund_webhook";
  created: any[] = [];
  reads: string[] = [];
  result: any;
  lose = false;
  verify: () => Promise<void> = async () => {};
  after: () => Promise<void> = async () => {};
  async verifyAccount() {
    await this.verify();
  }
  async createRefund(r: any) {
    this.created.push(r.id);
    this.result ||= {
      id: "re_exec_" + r.id.replaceAll("-", ""),
      object: "refund",
      payment_intent: r.object_id,
      amount: r.amount,
      currency: "eur",
      status: "succeeded",
      created: Math.floor(Date.now() / 1000),
      metadata: {
        advert_refund_instruction_id: r.id,
        advert_order_id: r.order_id,
      },
      destination_details: { secret: "MUST NOT STORE" },
    };
    await this.after();
    if (this.lose) throw Error("Lost response");
    return this.result;
  }
  async retrieveRefund(id: string) {
    this.reads.push(id);
    await this.after();
    return this.result;
  }
}

const dispatch = { expected_revision: 1, action: "dispatch" };
async function setup(send = true, who = "practitioner") {
  const a = await prepared(true, false, who),
    r = await requestAdvertRefund(actor(), a.id, {
      request_id: randomUUID(),
      amount: 1500,
      expected_remaining: a.amount,
      reason: "Synthetic signed refund update approval",
    }),
    p = new Provider();
  p.after = async () => {
    p.result.status = "pending";
  };
  if (send) await executeAdvertRefund(actor(), a.id, r.id, dispatch, p);
  return { a, r, p };
}
function envelope(
  object: any,
  type = "refund.updated",
  id = "evt_refund_" + randomUUID().replaceAll("-", ""),
) {
  return {
    id,
    type,
    created: Math.floor(Date.now() / 1000),
    livemode: false,
    request:
      type === "refund.created"
        ? {
            id: "req_" + randomUUID().replaceAll("-", ""),
            idempotency_key:
              "pitchside:advert-refund:" +
              object.metadata?.advert_refund_instruction_id,
          }
        : null,
    data: { object },
  };
}
function signed(
  e: any,
  signingSecret = secret,
  timestamp = Math.floor(Date.now() / 1000),
) {
  const raw = JSON.stringify(e);
  return {
    raw,
    signature: stripe.webhooks.generateTestHeaderString({
      payload: raw,
      secret: signingSecret,
      timestamp,
    }),
  };
}
async function receive(e: any) {
  const v = signed(e);
  await receiveAdvertRefundEvent(
    Buffer.from(v.raw),
    v.signature,
    secret,
    platform,
  );
  const saved = await one(
    pool,
    "select * from private.advert_refund_events where provider_event_id=$1",
    [e.id],
  );
  if (saved) events.push(saved.id);
  return saved;
}
async function processReceipt(e: any) {
  const saved = await receive(e);
  await processAdvertRefundEvent(saved.id);
  return one(pool, "select * from private.advert_refund_events where id=$1", [
    saved.id,
  ]);
}
const execution = (id: string) =>
  one(
    pool,
    "select * from private.advert_refund_executions where instruction_id=$1",
    [id],
  );
beforeAll(async () => {
  f = await createRefundFixture();
  aal1 = await enrollFinanceRequester(f);
  await setRequesterFinance(f, true);
  vi.stubEnv("STRIPE_ADVERT_REFUND_WEBHOOK_SECRET", secret);
  vi.stubEnv("STRIPE_ACCOUNT_ID", platform);
  const app = express();
  advertRefundWebhookRoutes(app);
  app.use(express.json());
  app.use(identify);
  advertRefundRecoveryRoutes(app, {
    accountId: platform,
    async verifyAccount() {},
    async retrieveEvent() {
      return served;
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
    "advert-refund-recovery:v1",
    "advert-refund-execution:v1",
    "advert-refund-instruction:v1",
  ]);
}, 130000);
afterAll(async () => {
  if (server) await new Promise<void>((r) => server.close(() => r()));
  vi.unstubAllEnvs();
  if (f) {
    const allEvents = await rows(
      pool,
      `select e.id from private.advert_refund_events e join private.advert_payment_orders a on a.platform_id=e.platform_id and (a.id=e.order_id or a.provider_object_id=e.intent_id) where a.job_id=any($1::uuid[])`,
      [f.jobs],
    );
    events.push(...allEvents.map((e) => e.id));
    await pool.query(
      "delete from private.account_closures where request_id=any($1::uuid[])",
      [closures],
    );
    await pool.query(
      "delete from private.deletion_requests where id=any($1::uuid[])",
      [closures],
    );
    await pool.query(
      "update private.advert_refund_events set observation_id=null where id=any($1::uuid[])",
      [events],
    );
    await pool.query(
      "delete from private.advert_refund_observations where instruction_id in(select id from private.advert_refund_instructions where job_id=any($1::uuid[]))",
      [f.jobs],
    );
    await pool.query(
      "delete from private.advert_refund_events where id=any($1::uuid[])",
      [events],
    );
    for (const t of [
      "advert_refund_attempts",
      "advert_refund_executions",
      "advert_refund_decisions",
    ])
      await pool.query(
        "delete from private." +
          t +
          " where instruction_id in(select id from private.advert_refund_instructions where job_id=any($1::uuid[]))",
        [f.jobs],
      );
    const instr = await rows(
      pool,
      "delete from private.advert_refund_instructions where job_id=any($1::uuid[]) returning id",
      [f.jobs],
    );
    const oldEvents = await rows(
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
      "delete from public.payments where job_id=any($1::uuid[])",
      [f.jobs],
    );
    await pool.query(
      "delete from private.advert_provider_events where id=any($1::uuid[])",
      [oldEvents.map((x) => x.id)],
    );
    await removeRequesterStaffFixture(f, resources);
    await cleanupRefundFixture(f, {
      resources: [
        ...resources,
        ...events,
        ...closures,
        ...instr.map((x) => x.id),
        ...oldEvents.map((x) => x.id),
        ...orders.map((x) => x.id),
      ],
    });
  }
  await runtime.end();
  await pool.end();
}, 30000);

afterEach(() => vi.unstubAllEnvs());
const recoveryInput = (e: any) => ({
  event_id: e.id,
  reason: "Recover missing original refund provider evidence",
});
const recoveryProvider = (e: any, overrides: any = {}) => ({
  accountId: platform,
  verifyAccount: vi.fn(async () => {}),
  retrieveEvent: vi.fn(async () => e),
  ...overrides,
});
const recover = (
  a: any,
  r: any,
  e: any,
  p: any = recoveryProvider(e),
  who = "admin",
) => recoverAdvertRefundEvent(actor(who), a.id, r.id, recoveryInput(e), p);
async function lost() {
  const x = await setup(false);
  x.p.lose = true;
  await expect(
    executeAdvertRefund(actor(), x.a.id, x.r.id, dispatch, x.p),
  ).rejects.toHaveProperty("status", 502);
  return x;
}
async function call(
  a: any,
  r: any,
  who = "admin",
  body: any = recoveryInput(served),
) {
  const response = await fetch(
    url +
      `/api/v1/admin/advert-payments/${a.id}/refund-instructions/${r.id}/recover-event`,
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
it("requires explicit sandbox configuration and never enables recovery from the refund dispatch flag", () => {
  vi.stubEnv("STRIPE_ADVERT_REFUND_RECOVERY_ENABLED", "false");
  vi.stubEnv("STRIPE_ADVERT_REFUNDS_ENABLED", "true");
  expect(advertRefundRecoveryConfigured()).toBe(false);
  expect(() => new StripeAdvertRefundRecoveryProvider()).toThrow(
    /not configured/,
  );
  vi.stubEnv("STRIPE_ADVERT_REFUND_RECOVERY_ENABLED", "true");
  vi.stubEnv("PAYMENT_PROVIDER", "stripe_test");
  vi.stubEnv("STRIPE_ACCOUNT_ID", platform);
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_live_not_allowed");
  expect(advertRefundRecoveryConfigured()).toBe(false);
});
it("uses only pinned authenticated SDK GETs, recovers a lost create and sends exact settlement email", async () => {
  const { a, r, p } = await lost();
  const e = envelope({ ...p.result, status: "succeeded" }, "refund.created"),
    calls: any[] = [];
  vi.stubEnv("STRIPE_ADVERT_REFUND_RECOVERY_ENABLED", "true");
  vi.stubEnv("PAYMENT_PROVIDER", "stripe_test");
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_offline_refund_recovery");
  vi.stubEnv("STRIPE_ACCOUNT_ID", platform);
  const sdk = new StripeAdvertRefundRecoveryProvider(
    Stripe.createFetchHttpClient(async (url: any, init: any) => {
      const u = new URL(url);
      calls.push([init.method, u.pathname]);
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
  const receipt = await recover(a, r, e, sdk);
  expect(calls).toEqual([
    ["GET", "/v1/account"],
    ["GET", "/v1/events/" + e.id],
  ]);
  await processAdvertRefundEvent(receipt.receipt_id);
  expect((await execution(r.id)).status).toBe("succeeded");
  expect(p.created).toHaveLength(1);
  const saved = await one(
    pool,
    "select * from private.advert_refund_events where id=$1",
    [receipt.receipt_id],
  );
  expect(saved.first_source).toBe("provider_api");
  expect(saved.api_recovered_at).toBeTruthy();
  expect(saved.webhook_received_at).toBeNull();
  expect(JSON.stringify(saved)).not.toContain("MUST NOT STORE");
  const notice = await one(
    pool,
    "select id from private.outbox where resource_id=$1 and event_type='advert.refund_updated' and metadata->>'refund_status'='succeeded'",
    [a.id],
  );
  const captured = await waitForNotificationCapture(notice.id, a.payer_id);
  expect(captured.delivery.href).toBe("/advert-payments/" + a.id);
  expect(
    (
      await one(
        pool,
        "select count(*)::int n from public.payments where job_id=$1 and kind='refund'",
        [a.job_id],
      )
    ).n,
  ).toBe(1);
});
it("deduplicates API-first and webhook-first arrivals without replacing provenance or repeating settlement", async () => {
  const { a, r, p } = await setup();
  const e = envelope({ ...p.result, status: "succeeded" });
  const result = await Promise.all([recover(a, r, e), recover(a, r, e)]);
  expect(result[0].receipt_id).toBe(result[1].receipt_id);
  const before = await one(
    pool,
    "select * from private.advert_refund_events where id=$1",
    [result[0].receipt_id],
  );
  await receive(e);
  await processAdvertRefundEvent(before.id);
  const after = await one(
    pool,
    "select * from private.advert_refund_events where id=$1",
    [before.id],
  );
  expect(after.first_source).toBe("provider_api");
  expect(after.api_recovered_at).toEqual(before.api_recovered_at);
  expect(after.webhook_received_at).toBeTruthy();
  await expect(
    pool.query(
      "update private.advert_refund_events set api_recovered_at=clock_timestamp()+interval '1 hour' where id=$1",
      [before.id],
    ),
  ).rejects.toThrow("Refund receipt provenance is immutable");
  const second = envelope({ ...p.result, status: "pending" });
  const original = await receive(second);
  await recover(a, r, second);
  const same = await one(
    pool,
    "select * from private.advert_refund_events where id=$1",
    [original.id],
  );
  expect(same.first_source).toBe("webhook");
  expect(same.webhook_received_at).toEqual(original.webhook_received_at);
  expect(same.api_recovered_at).toBeTruthy();
  await processAdvertRefundEvent(original.id);
  expect((await execution(r.id)).status).toBe("succeeded");
});
it("enforces actual HTTP guest, payer, aal1 and delegated current-finance boundaries", async () => {
  const { a, r, p } = await setup();
  served = envelope({ ...p.result, status: "succeeded" });
  for (const [who, status] of [
    ["guest", 401],
    ["practitioner", 403],
    ["aal1", 403],
  ] as const)
    expect((await call(a, r, who)).status).toBe(status);
  const response = await call(a, r, "requester");
  expect(response.status, JSON.stringify(response.data)).toBe(200);
  expect(response.cache).toBe("no-store");
  expect(
    (
      await call(a, r, "admin", {
        ...recoveryInput(served),
        platform_id: "acct_browser",
      })
    ).status,
  ).toBe(400);
});
it.each([
  ["amount", { amount: 1 }],
  ["currency", { currency: "usd" }],
  ["payment", { payment_intent: "pi_wrong" }],
  ["refund", { id: "re_wrong" }],
  [
    "metadata",
    {
      metadata: {
        advert_refund_instruction_id: randomUUID(),
        advert_order_id: randomUUID(),
      },
    },
  ],
])(
  "rejects mismatched %s evidence before any receipt or ledger",
  async (_label, patch) => {
    const { a, r, p } = await setup();
    const e = envelope({ ...p.result, ...patch, status: "succeeded" });
    await expect(recover(a, r, e)).rejects.toHaveProperty("status", 409);
    expect(
      await one(
        pool,
        "select id from private.advert_refund_events where provider_event_id=$1",
        [e.id],
      ),
    ).toBeUndefined();
    expect((await execution(r.id)).ledger_id).toBeNull();
  },
);
it("requires original creation proof and rejects an event created outside the original request window", async () => {
  const { a, r, p } = await lost();
  const later = envelope({ ...p.result, status: "succeeded" });
  await expect(recover(a, r, later)).rejects.toHaveProperty("status", 409);
  const wrong = envelope(
    { ...p.result, status: "succeeded" },
    "refund.created",
  );
  wrong.request!.idempotency_key = "another_request";
  await expect(recover(a, r, wrong)).rejects.toHaveProperty("status", 409);
  await transaction(async (db) => {
    await db.query("set local session_replication_role='replica'");
    await db.query(
      "update private.advert_refund_executions set first_started_at=clock_timestamp()-interval '24 hours' where instruction_id=$1",
      [r.id],
    );
  });
  const tooLate = envelope(
    { ...p.result, status: "succeeded" },
    "refund.created",
  );
  await expect(recover(a, r, tooLate)).rejects.toHaveProperty("status", 409);
  const held = await processReceipt(tooLate);
  expect(held.status).toBe("review");
  expect(held.error).toBe("event_mismatch");
  expect((await execution(r.id)).provider_refund_id).toBeNull();
});
it("recovers original creation after the retry window without sending another refund", async () => {
  const { a, r, p } = await lost();
  const created = Math.floor(Date.now() / 1000) - 24 * 3600;
  await transaction(async (db) => {
    await db.query("set local session_replication_role='replica'");
    await db.query(
      "update private.advert_refund_executions set first_started_at=to_timestamp($2) where instruction_id=$1",
      [r.id, created],
    );
  });
  const e = envelope(
    { ...p.result, created, status: "succeeded" },
    "refund.created",
  );
  e.created = created;
  const received = await recover(a, r, e);
  await processAdvertRefundEvent(received.receipt_id);
  expect((await execution(r.id)).status).toBe("succeeded");
  expect(p.created).toHaveLength(1);
});
it("rejects provider identity, live/Connect/context crossover and unexpected event identities", async () => {
  const { a, r, p } = await setup();
  const e = envelope({ ...p.result, status: "succeeded" });
  const wrong = recoveryProvider(e, { accountId: "acct_other" });
  await expect(recover(a, r, e, wrong)).rejects.toHaveProperty("status", 409);
  expect(wrong.verifyAccount).not.toHaveBeenCalled();
  for (const patch of [
    { id: "evt_other" },
    { livemode: true },
    { account: "acct_connected" },
    { context: "acct_elsewhere" },
    { type: "payment_intent.succeeded" },
  ])
    await expect(
      recover(a, r, e, recoveryProvider({ ...e, ...patch })),
    ).rejects.toHaveProperty("status");
  expect((await execution(r.id)).ledger_id).toBeNull();
});
it("rechecks revocation after provider verification before retrieval", async () => {
  const { a, r, p } = await setup();
  const e = envelope({ ...p.result, status: "succeeded" }),
    source = recoveryProvider(e, {
      verifyAccount: async () => setRequesterFinance(f, false),
    });
  try {
    await expect(recover(a, r, e, source, "requester")).rejects.toHaveProperty(
      "status",
      403,
    );
    expect(source.retrieveEvent).not.toHaveBeenCalled();
  } finally {
    await setRequesterFinance(f, true);
  }
});
it("discards returned private evidence when finance is revoked during retrieval", async () => {
  const { a, r, p } = await setup();
  const e = envelope({ ...p.result, status: "succeeded" }),
    source = recoveryProvider(e, {
      retrieveEvent: async () => {
        await setRequesterFinance(f, false);
        return e;
      },
    });
  try {
    await expect(recover(a, r, e, source, "requester")).rejects.toHaveProperty(
      "status",
      403,
    );
    expect(
      await one(
        pool,
        "select id from private.advert_refund_events where provider_event_id=$1",
        [e.id],
      ),
    ).toBeUndefined();
    expect(
      await one(
        pool,
        "select id from private.audit where event='advert.refund_recovery_received' and detail->>'event_id'=$1",
        [e.id],
      ),
    ).toBeUndefined();
  } finally {
    await setRequesterFinance(f, true);
  }
});
it("retains review holds on duplicate recovery and returns safe errors for unavailable provider evidence", async () => {
  const { a, r, p } = await setup();
  const e = envelope({ ...p.result, status: "succeeded" });
  const saved = await receive(e);
  await pool.query(
    "update private.advert_refund_events set status='review',error='processing_failed' where id=$1",
    [saved.id],
  );
  expect((await recover(a, r, e)).status).toBe("review");
  const unavailable = recoveryProvider(e, {
    retrieveEvent: async () => {
      throw Error("PRIVATE PROVIDER DIAGNOSTIC");
    },
  });
  await expect(recover(a, r, e, unavailable)).rejects.toMatchObject({
    status: 503,
    message:
      "Refund event could not be retrieved. No evidence was imported; do not start a replacement refund.",
  });
  expect((await execution(r.id)).ledger_id).toBeNull();
});
it("requires live MFA before provider access and consumes the retained budget before another GET", async () => {
  const { a, r, p } = await setup();
  const e = envelope({ ...p.result, status: "succeeded" }),
    source = recoveryProvider(e);
  await expect(
    recoverAdvertRefundEvent(
      { ...actor(), auth_session_id: undefined },
      a.id,
      r.id,
      recoveryInput(e),
      source,
    ),
  ).rejects.toHaveProperty("status", 403);
  expect(source.verifyAccount).not.toHaveBeenCalled();
  const key = rateLimitKey(
    process.env.RATE_LIMIT_SECRET!,
    "advert-refund-recovery:v1",
    actor().id,
  );
  const b = await one(
    pool,
    "select case when expires_at>clock_timestamp() then hits else 0 end hits from private.rate_limit_buckets where key_hash=$1",
    [key],
  );
  for (let i = 0; i < 10 - (b?.hits || 0); i++) await recover(a, r, e, source);
  const calls = source.retrieveEvent.mock.calls.length;
  await expect(recover(a, r, e, source)).rejects.toHaveProperty("status", 429);
  expect(source.retrieveEvent).toHaveBeenCalledTimes(calls);
});
