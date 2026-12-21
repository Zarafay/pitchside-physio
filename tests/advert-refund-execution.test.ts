import express from "express";
import type { Server } from "node:http";
import { identify } from "../apps/api/src/auth.ts";
import { advertRefundExecutionRoutes } from "../apps/api/src/payments/advert-refund-execution.ts";
import { rateLimitKey } from "../apps/api/src/rate-limit.ts";
import {
  beforeAll,
  beforeEach,
  afterAll,
  afterEach,
  it,
  expect,
  vi,
} from "vitest";
import { randomUUID } from "node:crypto";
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
  cancelAdvertRefund,
  advertRefundSummary,
} from "../apps/api/src/payments/advert-refund-instructions.ts";
import { executeAdvertRefund } from "../apps/api/src/payments/advert-refund-execution.ts";
import {
  StripeAdvertRefundProvider,
  type AdvertRefundProvider,
} from "../apps/api/src/payments/advert-refund-provider.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
import { deletionHolds } from "../apps/api/src/deletion-requests.ts";
import { advertRefundHistory } from "../apps/api/src/payments/advert-history.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
let f: RefundFixture,
  server: Server,
  url: string,
  transportProvider: AdvertRefundProvider | undefined;
const runtime = runtimePool(),
  resources: string[] = [];
const actor = (who = "admin") => ({
  ...f.people[who],
  mfa_verified: true,
  auth_session_id: JSON.parse(
    Buffer.from(f.people[who].token.split(".")[1], "base64url").toString(),
  ).session_id,
});
async function prepared(capture = true, closed = false) {
  const u = actor("practitioner");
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
      accountId: "acct_refund_execution",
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
  accountId = "acct_refund_execution";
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
const dispatch = { expected_revision: 1, action: "dispatch" },
  refresh = { expected_revision: 1, action: "refresh" };
async function setup(amount = 1500) {
  const a = await prepared();
  const r = await requestAdvertRefund(actor(), a.id, {
    request_id: randomUUID(),
    amount,
    expected_remaining: a.amount,
    reason: "Synthetic original capture refund approval",
  });
  return { a, r, p: new Provider() };
}
const execution = (id: string) =>
  one(
    pool,
    "select * from private.advert_refund_executions where instruction_id=$1",
    [id],
  );
beforeAll(async () => {
  f = await createRefundFixture();
  const app = express();
  app.use(express.json());
  app.use(identify);
  advertRefundExecutionRoutes(
    app,
    () => transportProvider || new StripeAdvertRefundProvider(),
  );
  app.use((e: any, _q: any, r: any, _n: any) =>
    r.status(e.status || 400).json({ error: e.message }),
  );
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", r));
  url = "http://127.0.0.1:" + (server.address() as any).port;
}, 30000);
beforeEach(async () => {
  for (const scope of [
    "advert-refund-execution:v1",
    "advert-refund-instruction:v1",
  ]) {
    const b = await one(
      pool,
      "select hits,greatest(0,ceil(extract(epoch from expires_at-clock_timestamp())))::int seconds from private.rate_limit_buckets where key_hash=$1",
      [rateLimitKey(process.env.RATE_LIMIT_SECRET!, scope, actor().id)],
    );
    if (b?.hits >= 6 && b.seconds > 0)
      await new Promise((r) => setTimeout(r, (b.seconds + 1) * 1000));
  }
}, 130000);
afterEach(async () => {
  vi.unstubAllEnvs();
  transportProvider = undefined;
});
afterAll(async () => {
  if (server) await new Promise<void>((r) => server.close(() => r()));
  if (f) {
    const ids = f.jobs;
    await pool.query(
      "delete from private.advert_refund_observations where instruction_id in(select id from private.advert_refund_instructions where job_id=any($1::uuid[]))",
      [ids],
    );
    await pool.query(
      "delete from private.advert_refund_attempts where instruction_id in(select id from private.advert_refund_instructions where job_id=any($1::uuid[]))",
      [ids],
    );
    await pool.query(
      "delete from private.advert_refund_executions where instruction_id in(select id from private.advert_refund_instructions where job_id=any($1::uuid[]))",
      [ids],
    );
    await pool.query(
      "delete from private.advert_refund_decisions where instruction_id in(select id from private.advert_refund_instructions where job_id=any($1::uuid[]))",
      [ids],
    );
    const instr = await rows(
      pool,
      "delete from private.advert_refund_instructions where job_id=any($1::uuid[]) returning id",
      [ids],
    );
    const events = await rows(
      pool,
      "select id from private.advert_provider_events where job_id=any($1::uuid[])",
      [ids],
    );
    const orders = await rows(
      pool,
      "delete from private.advert_payment_orders where job_id=any($1::uuid[]) returning id",
      [ids],
    );
    await pool.query(
      "delete from public.payments where job_id=any($1::uuid[])",
      [ids],
    );
    await pool.query(
      "delete from private.advert_provider_events where id=any($1::uuid[])",
      [events.map((x) => x.id)],
    );
    await cleanupRefundFixture(f, {
      resources: [
        ...resources,
        ...instr.map((x) => x.id),
        ...events.map((x) => x.id),
        ...orders.map((x) => x.id),
      ],
    });
  }
  await runtime.end();
  await pool.end();
}, 30000);

it("offers only current finance actions before, during and after dispatch", async () => {
  vi.stubEnv("APP_ENV", "local");
  vi.stubEnv("PAYMENT_PROVIDER", "stripe_test");
  vi.stubEnv("STRIPE_ADVERT_REFUNDS_ENABLED", "true");
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_injected_action_policy");
  vi.stubEnv("STRIPE_ACCOUNT_ID", "acct_refund_execution");
  const { a, r, p } = await setup();
  const actions = async () =>
    (await advertRefundHistory(actor(), a.id, {})).items[0];
  expect(await actions()).toMatchObject({
    can_cancel: true,
    can_dispatch: true,
    can_refresh: false,
  });
  p.verify = async () => {
    expect(await actions()).toMatchObject({
      can_cancel: false,
      can_dispatch: false,
      can_refresh: false,
    });
  };
  p.after = async () => {
    p.result.status = "pending";
  };
  await executeAdvertRefund(actor(), a.id, r.id, dispatch, p);
  expect(await actions()).toMatchObject({
    can_cancel: false,
    can_dispatch: false,
    can_refresh: true,
  });
  p.after = async () => {
    p.result.status = "succeeded";
  };
  await executeAdvertRefund(actor(), a.id, r.id, refresh, p);
  expect(await actions()).toMatchObject({
    can_cancel: false,
    can_dispatch: false,
    can_refresh: true,
  });
  const other = await setup();
  await cancelAdvertRefund(actor(), other.a.id, other.r.id, {
    command_id: randomUUID(),
    expected_revision: 1,
    reason: "Cancel this unsent UI test instruction",
  });
  expect(
    (await advertRefundHistory(actor(), other.a.id, {})).items[0],
  ).toMatchObject({
    can_cancel: false,
    can_dispatch: false,
    can_refresh: false,
  });
});

it("settles one partial refund and replays without another provider write or ledger entry", async () => {
  const { a, r, p } = await setup();
  const first = await executeAdvertRefund(actor(), a.id, r.id, dispatch, p);
  expect(first.status).toBe("succeeded");
  expect(await executeAdvertRefund(actor(), a.id, r.id, dispatch, p)).toEqual(
    first,
  );
  await executeAdvertRefund(actor(), a.id, r.id, refresh, p);
  expect(p.created).toHaveLength(1);
  expect(p.reads).toHaveLength(1);
  expect(
    await one(
      pool,
      "select count(*)::int n from public.payments where idempotency_key=$1",
      ["pitchside:advert-refund-ledger:" + r.id],
    ),
  ).toEqual({ n: 1 });
  const summary = await advertRefundSummary(pool, a, true);
  expect(summary).toMatchObject({
    refunded_amount: 1500,
    reserved_amount: 0,
    refundable_amount: a.amount - 1500,
  });
  expect(
    (await deletionHolds(runtime, a.payer_id)).counts.advert_refund_review,
  ).toBe(0);
  const original = await one(
    pool,
    "select status,paid_ledger_id,published_at from private.advert_payment_orders where id=$1",
    [a.id],
  );
  expect(original.status).toBe("published");
  expect(original.paid_ledger_id).toBe(a.paid_ledger_id);
  expect(original.published_at).toEqual(a.published_at);
  const evidence = await rows(
    pool,
    "select * from private.advert_refund_observations where instruction_id=$1",
    [r.id],
  );
  expect(evidence).toHaveLength(1);
  expect(JSON.stringify(evidence)).not.toContain("MUST NOT STORE");
  await expect(
    cancelAdvertRefund(actor(), a.id, r.id, {
      command_id: randomUUID(),
      expected_revision: 1,
      reason: "Cannot cancel a sent refund instruction",
    }),
  ).rejects.toHaveProperty("status", 409);
});
it("keeps a lost response reserved and retries the same immutable instruction", async () => {
  const { a, r, p } = await setup();
  p.lose = true;
  await expect(
    executeAdvertRefund(actor(), a.id, r.id, dispatch, p),
  ).rejects.toHaveProperty("status", 502);
  expect(await execution(r.id)).toMatchObject({
    status: "uncertain",
    provider_refund_id: null,
  });
  expect((await advertRefundSummary(pool, a, true)).reserved_amount).toBe(1500);
  p.lose = false;
  expect(
    (await executeAdvertRefund(actor(), a.id, r.id, dispatch, p)).status,
  ).toBe("succeeded");
  expect(p.created).toEqual([r.id, r.id]);
  expect((await execution(r.id)).ledger_id).toBeTruthy();
});
it("serializes simultaneous dispatch requests and never offers unsent cancellation after a claim", async () => {
  const { a, r, p } = await setup();
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>((r) => (release = r)),
    started = new Promise<void>((r) => (entered = r));
  p.verify = async () => {
    entered();
    await gate;
  };
  const first = executeAdvertRefund(actor(), a.id, r.id, dispatch, p);
  await started;
  try {
    await expect(
      executeAdvertRefund(actor(), a.id, r.id, dispatch, p),
    ).rejects.toHaveProperty("status", 409);
    await expect(
      cancelAdvertRefund(actor(), a.id, r.id, {
        command_id: randomUUID(),
        expected_revision: 1,
        reason: "Concurrent unsent cancellation must fail",
      }),
    ).rejects.toHaveProperty("status", 409);
  } finally {
    release();
    await first;
  }
  expect(p.created).toHaveLength(1);
});
it("tracks pending status then authenticated success; old phase notices become unreadable", async () => {
  const { a, r, p } = await setup();
  p.after = async () => {
    p.result.status = "pending";
  };
  await executeAdvertRefund(actor(), a.id, r.id, dispatch, p);
  const pending = await one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='advert.refund_updated' and metadata->>'refund_status'='pending'",
    [a.id],
  );
  expect(
    (await deletionHolds(runtime, a.payer_id)).counts.advert_refund_review,
  ).toBe(1);
  p.after = async () => {
    p.result.status = "succeeded";
  };
  await executeAdvertRefund(actor(), a.id, r.id, refresh, p);
  expect(
    await one(
      runtime,
      "select private.can_read_advert_payment_notice($1,$2) allowed",
      [pending.id, a.payer_id],
    ),
  ).toEqual({ allowed: false });
  const success = await one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='advert.refund_updated' and metadata->>'refund_status'='succeeded'",
    [a.id],
  );
  const captured = await waitForNotificationCapture(success.id, a.payer_id);
  expect(captured.delivery.body).toContain("confirmed by the payment provider");
});
it("releases failed provider refunds and holds contradictory later success for reconciliation", async () => {
  const { a, r, p } = await setup();
  p.after = async () => {
    p.result.status = "failed";
  };
  expect(
    (await executeAdvertRefund(actor(), a.id, r.id, dispatch, p)).status,
  ).toBe("failed");
  expect(await advertRefundSummary(pool, a, true)).toMatchObject({
    refunded_amount: 0,
    reserved_amount: 0,
    refundable_amount: a.amount,
  });
  const next = await requestAdvertRefund(actor(), a.id, {
    request_id: randomUUID(),
    amount: 500,
    expected_remaining: a.amount,
    reason: "New decision after confirmed provider failure",
  });
  expect(next.status).toBe("queued");
  p.after = async () => {
    p.result.status = "succeeded";
  };
  expect(
    (await executeAdvertRefund(actor(), a.id, r.id, refresh, p)).status,
  ).toBe("review");
  expect((await execution(r.id)).ledger_id).toBeTruthy();
  expect(
    (await deletionHolds(runtime, a.payer_id)).counts.advert_refund_review,
  ).toBeGreaterThan(0);
});
it("quarantines mismatched provider identity without ledger mutation or releasing the reservation", async () => {
  const { a, r, p } = await setup();
  p.after = async () => {
    p.result.amount++;
  };
  expect(
    (await executeAdvertRefund(actor(), a.id, r.id, dispatch, p)).status,
  ).toBe("review");
  expect(await execution(r.id)).toMatchObject({
    ledger_id: null,
    provider_refund_id: null,
    hold_reason: "response_mismatch",
  });
  expect((await advertRefundSummary(pool, a, true)).reserved_amount).toBe(1500);
  await expect(
    executeAdvertRefund(actor(), a.id, r.id, dispatch, p),
  ).rejects.toHaveProperty("status", 409);
});
it("rechecks finance authority after provider account lookup before sending money", async () => {
  const { a, r, p } = await setup();
  p.verify = async () => {
    await pool.query(
      "update public.profiles set verification_status='suspended' where id=$1",
      [actor().id],
    );
  };
  try {
    await expect(
      executeAdvertRefund(actor(), a.id, r.id, dispatch, p),
    ).rejects.toHaveProperty("status", 403);
    expect(p.created).toHaveLength(0);
  } finally {
    await pool.query(
      "update public.profiles set verification_status='verified' where id=$1",
      [actor().id],
    );
  }
});
it("retains a valid provider result after authority is revoked during the request", async () => {
  const { a, r, p } = await setup();
  p.after = async () => {
    await pool.query(
      "update public.profiles set verification_status='suspended' where id=$1",
      [actor().id],
    );
  };
  try {
    await expect(
      executeAdvertRefund(actor(), a.id, r.id, dispatch, p),
    ).rejects.toHaveProperty("status", 403);
    expect(await execution(r.id)).toMatchObject({ status: "succeeded" });
    expect((await execution(r.id)).ledger_id).toBeTruthy();
  } finally {
    await pool.query(
      "update public.profiles set verification_status='verified' where id=$1",
      [actor().id],
    );
  }
});
it("keeps provider observations, attempts and settled ledger immutable to runtime", async () => {
  const { a, r, p } = await setup();
  await executeAdvertRefund(actor(), a.id, r.id, dispatch, p);
  for (const table of [
    "advert_refund_observations",
    "advert_refund_attempts",
  ]) {
    await expect(
      runtime.query(`delete from private.${table} where instruction_id=$1`, [
        r.id,
      ]),
    ).rejects.toHaveProperty("code", "42501");
    for (const role of ["anon", "authenticated"])
      expect(
        (
          await one(
            pool,
            "select has_table_privilege($1,$2,'SELECT') allowed",
            [role, "private." + table],
          )
        ).allowed,
      ).toBe(false);
  }
  await expect(
    runtime.query("update public.payments set amount=1 where id=$1", [
      (await execution(r.id)).ledger_id,
    ]),
  ).rejects.toHaveProperty("code", "42501");
  await expect(
    runtime.query(
      "update private.advert_refund_executions set provider_refund_id='re_other' where instruction_id=$1",
      [r.id],
    ),
  ).rejects.toHaveProperty("code", "42501");
});
it("pins the real Stripe SDK to sandbox account, original intent, amount and stable idempotency key", async () => {
  vi.stubEnv("APP_ENV", "local");
  vi.stubEnv("PAYMENT_PROVIDER", "stripe_test");
  vi.stubEnv("STRIPE_ADVERT_REFUNDS_ENABLED", "true");
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_offline_refund");
  vi.stubEnv("STRIPE_ACCOUNT_ID", "acct_transport");
  const calls: any[] = [];
  const p = new StripeAdvertRefundProvider(
    Stripe.createFetchHttpClient(async (url, init) => {
      calls.push({
        url: String(url),
        body: new URLSearchParams(String(init?.body || "")),
        headers: new Headers(init?.headers),
      });
      return new Response(
        JSON.stringify(
          String(url).endsWith("/account")
            ? { id: "acct_transport" }
            : { id: "re_transport" },
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }),
  );
  await p.verifyAccount();
  const id = randomUUID(),
    order_id = randomUUID();
  await p.createRefund({
    id,
    order_id,
    object_id: "pi_original",
    amount: 1500,
  });
  await p.retrieveRefund("re_transport");
  expect(calls[1].headers.get("Idempotency-Key")).toBe(
    "pitchside:advert-refund:" + id,
  );
  expect(calls[1].body.get("payment_intent")).toBe("pi_original");
  expect(calls[1].body.get("amount")).toBe("1500");
  expect(calls[1].body.get("metadata[advert_refund_instruction_id]")).toBe(id);
  expect(calls[1].body.has("reason")).toBe(false);
  expect(calls[2].url).toContain("/refunds/re_transport");
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_live_forbidden");
  expect(() => new StripeAdvertRefundProvider()).toThrow();
});

it("holds expired unknown dispatch without making another provider call", async () => {
  const { a, r, p } = await setup();
  p.lose = true;
  await expect(
    executeAdvertRefund(actor(), a.id, r.id, dispatch, p),
  ).rejects.toHaveProperty("status", 502);
  // Only this admin fixture transaction backdates the immutable clock. Runtime
  // cannot change it; all triggers remain enabled outside this transaction.
  await transaction(async (db) => {
    await db.query("set local session_replication_role='replica'");
    await db.query(
      "update private.advert_refund_executions set first_started_at=clock_timestamp()-interval '24 hours' where instruction_id=$1",
      [r.id],
    );
  });
  p.lose = false;
  expect(
    await executeAdvertRefund(actor(), a.id, r.id, dispatch, p),
  ).toMatchObject({
    status: "review",
    review_reason: "idempotency_window_expired",
  });
  expect(p.created).toHaveLength(1);
});
it("does not downgrade a settled refund on stale pending reads and keeps terminal conflicts held", async () => {
  const { a, r, p } = await setup();
  await executeAdvertRefund(actor(), a.id, r.id, dispatch, p);
  p.result.status = "pending";
  expect(
    (await executeAdvertRefund(actor(), a.id, r.id, refresh, p)).status,
  ).toBe("succeeded");
  p.result.status = "failed";
  expect(
    (await executeAdvertRefund(actor(), a.id, r.id, refresh, p)).status,
  ).toBe("review");
  p.result.status = "succeeded";
  expect(
    (await executeAdvertRefund(actor(), a.id, r.id, refresh, p)).status,
  ).toBe("review");
  expect((await advertRefundSummary(runtime, a, true)).refunded_amount).toBe(
    1500,
  );
});
it("rejects direct runtime claims without an authorized attempt receipt", async () => {
  const { a, r } = await setup();
  await expect(
    runtime.query(
      "insert into private.advert_refund_executions(instruction_id,status,platform_id,claim_token,lease_until) values($1,'dispatching',$2,$3,clock_timestamp()+interval '90 seconds')",
      [r.id, a.platform_id, randomUUID()],
    ),
  ).rejects.toHaveProperty("code", "23514");
  expect(await execution(r.id)).toBeUndefined();
});

it("keeps action-required reserved and releases only an authenticated canceled result", async () => {
  const { a, r, p } = await setup();
  p.after = async () => {
    p.result.status = "requires_action";
  };
  expect(
    (await executeAdvertRefund(actor(), a.id, r.id, dispatch, p)).status,
  ).toBe("requires_action");
  expect((await advertRefundSummary(runtime, a, true)).reserved_amount).toBe(
    1500,
  );
  p.after = async () => {
    p.result.status = "canceled";
  };
  expect(
    (await executeAdvertRefund(actor(), a.id, r.id, refresh, p)).status,
  ).toBe("canceled");
  expect(await advertRefundSummary(runtime, a, true)).toMatchObject({
    reserved_amount: 0,
    refunded_amount: 0,
    refundable_amount: a.amount,
  });
});
it("requires durable matching evidence for direct SQL provider phases", async () => {
  const { a, r, p } = await setup();
  p.lose = true;
  await expect(
    executeAdvertRefund(actor(), a.id, r.id, dispatch, p),
  ).rejects.toHaveProperty("status", 502);
  await expect(
    runtime.query(
      "update private.advert_refund_executions set status='pending',revision=revision+1,hold_reason=null where instruction_id=$1",
      [r.id],
    ),
  ).rejects.toHaveProperty("code", "23514");
  await expect(
    runtime.query(
      "update private.advert_refund_executions set provider_refund_id='re_fabricated' where instruction_id=$1",
      [r.id],
    ),
  ).rejects.toHaveProperty("code", "23514");
});
it("mounts the authenticated HTTP action and denies the payer while accepting current MFA finance", async () => {
  const { a, r, p } = await setup();
  transportProvider = p;
  const endpoint =
    url +
    "/api/v1/admin/advert-payments/" +
    a.id +
    "/refund-instructions/" +
    r.id +
    "/execute";
  const send = (who: string) =>
    fetch(endpoint, {
      method: "POST",
      headers: {
        authorization: "Bearer " + f.people[who].token,
        "content-type": "application/json",
      },
      body: JSON.stringify(dispatch),
    });
  const denied = await send("practitioner");
  expect(denied.status).toBe(403);
  expect(p.created).toHaveLength(0);
  const accepted = await send("admin");
  expect(accepted.status).toBe(200);
  expect(await accepted.json()).toMatchObject({ status: "succeeded" });
  expect(accepted.headers.get("cache-control")).toBe("no-store");
});

it("allows delegated MFA finance to dispatch through the mounted HTTP action", async () => {
  const { a, r, p } = await setup();
  transportProvider = p;
  await pool.query(
    "insert into private.staff_access(user_id,permissions) values($1,array['finance'])",
    [f.people.admin.id],
  );
  await pool.query("update public.profiles set is_admin=false where id=$1", [
    f.people.admin.id,
  ]);
  try {
    const passwordOnly = await fetch(
      `${url}/api/v1/admin/advert-payments/${a.id}/refund-instructions/${r.id}/execute`,
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + f.people.password.token,
          "content-type": "application/json",
        },
        body: JSON.stringify(dispatch),
      },
    );
    expect(passwordOnly.status).toBe(403);
    expect(p.created).toHaveLength(0);
    const response = await fetch(
      `${url}/api/v1/admin/advert-payments/${a.id}/refund-instructions/${r.id}/execute`,
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + f.people.admin.token,
          "content-type": "application/json",
        },
        body: JSON.stringify(dispatch),
      },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "succeeded" });
    expect(p.created).toHaveLength(1);
  } finally {
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      f.people.admin.id,
    ]);
    await pool.query("delete from private.staff_access where user_id=$1", [
      f.people.admin.id,
    ]);
  }
});
