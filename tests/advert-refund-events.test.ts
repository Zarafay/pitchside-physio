import { waitForActorBudget } from "./helpers/actor-budget.ts";
import { beforeAll, afterAll, beforeEach, it, expect, vi } from "vitest";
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
import { advertEventPage } from "../apps/api/src/payments/advert-history.ts";
import { financeNoticeContext } from "../apps/api/src/finance-notifications.ts";
import { deletionHolds } from "../apps/api/src/deletion-requests.ts";
import { buildAccountExport } from "../apps/api/src/account-export.ts";
import {
  startAccountClosure,
  processAccountClosures,
  closurePolicy,
} from "../apps/api/src/account-closure.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
const secret = "whsec_local_advert_refund_events",
  platform = "acct_refund_webhook",
  stripe = new Stripe("sk_test_offline_refund_webhook");
const runtime = runtimePool(),
  events: string[] = [],
  closures: string[] = [],
  resources: string[] = [];
let f: RefundFixture, server: Server, url: string;
const actor = (who = "admin") => ({
  ...f.people[who],
  mfa_verified: true,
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
  vi.stubEnv("STRIPE_ADVERT_REFUND_WEBHOOK_SECRET", secret);
  vi.stubEnv("STRIPE_ACCOUNT_ID", platform);
  const app = express();
  advertRefundWebhookRoutes(app);
  app.use((e: any, _q: any, r: any, _n: any) =>
    r.status(e.status || 400).json({ error: e.message }),
  );
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", r));
  url = "http://127.0.0.1:" + (server.address() as any).port;
}, 30000);
beforeEach(async () => {
  await waitForActorBudget(actor().id, [
    "advert-refund-execution:v1",
    "advert-refund-instruction:v1",
  ]);
}, 130000);
afterAll(async () => {
  if (server) await new Promise<void>((r) => server.close(() => r()));
  vi.unstubAllEnvs();
  if (f) {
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

it("accepts signed HTTP callbacks, rejects wrong secrets/expired signatures/live or connected-account events", async () => {
  const { a, r, p } = await setup();
  const e = envelope({ ...p.result, status: "succeeded" });
  for (const v of [
    signed(e, "whsec_wrong"),
    signed(e, secret, Math.floor(Date.now() / 1000) - 600),
  ]) {
    const res = await fetch(url + "/api/webhooks/stripe-advert-refunds", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "stripe-signature": v.signature,
      },
      body: v.raw,
    });
    expect(res.status).toBe(400);
  }
  for (const invalid of [
    { ...e, livemode: true },
    { ...e, account: "acct_connected" },
  ])
    await expect(receive(invalid)).rejects.toHaveProperty("status", 400);
  const v = signed(e),
    res = await fetch(url + "/api/webhooks/stripe-advert-refunds", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "stripe-signature": v.signature,
      },
      body: v.raw,
    });
  expect(res.status).toBe(200);
  const row = await one(
    pool,
    "select * from private.advert_refund_events where provider_event_id=$1",
    [e.id],
  );
  events.push(row.id);
  await processAdvertRefundEvent(row.id);
  expect((await execution(r.id)).status).toBe("succeeded");
  expect((await execution(r.id)).ledger_id).toBeTruthy();
  expect(
    (
      await one(
        pool,
        "select paid_ledger_id from private.advert_payment_orders where id=$1",
        [a.id],
      )
    ).paid_ledger_id,
  ).toBe(a.paid_ledger_id);
});
it("deduplicates concurrent receipts and settlement while stripping arbitrary provider payload fields", async () => {
  const { a, r, p } = await setup(),
    e = envelope({
      ...p.result,
      status: "succeeded",
      receipt_number: "PRIVATE",
      metadata: { ...p.result.metadata, secret: "PRIVATE" },
    });
  const v = signed(e);
  await Promise.all(
    Array.from({ length: 4 }, () =>
      receiveAdvertRefundEvent(
        Buffer.from(v.raw),
        v.signature,
        secret,
        platform,
      ),
    ),
  );
  const saved = await one(
    pool,
    "select * from private.advert_refund_events where provider_event_id=$1",
    [e.id],
  );
  events.push(saved.id);
  await Promise.all([
    processAdvertRefundEvent(saved.id),
    processAdvertRefundEvent(saved.id),
  ]);
  expect(JSON.stringify(saved.payload)).not.toContain("PRIVATE");
  expect(JSON.stringify(saved.payload)).not.toContain("MUST NOT STORE");
  expect(
    await one(
      pool,
      "select count(*)::int n from public.payments where idempotency_key=$1",
      ["pitchside:advert-refund-ledger:" + r.id],
    ),
  ).toEqual({ n: 1 });
  expect(
    await one(
      pool,
      "select count(*)::int n from private.outbox where resource_id=$1 and event_type='advert.refund_updated' and metadata->>'refund_status'='succeeded'",
      [a.id],
    ),
  ).toEqual({ n: 1 });
  await expect(
    receive({ ...e, data: { object: { ...e.data.object, amount: 1 } } }),
  ).rejects.toHaveProperty("status", 409);
});
it("handles webhook settlement before the create response and ignores its older pending result", async () => {
  const { a, r, p } = await setup(false);
  p.after = async () => {
    p.result.status = "pending";
    await processReceipt(
      envelope({ ...p.result, status: "succeeded" }, "refund.created"),
    );
  };
  expect(
    (await executeAdvertRefund(actor(), a.id, r.id, dispatch, p)).status,
  ).toBe("succeeded");
  expect(p.created).toHaveLength(1);
  const older = await processReceipt(
    envelope({ ...p.result, status: "pending" }, "refund.created"),
  );
  expect(older.status).toBe("processed");
  expect((await execution(r.id)).status).toBe("succeeded");
});
it("settles an uncertain create after the finance actor loses access, with no replacement refund call", async () => {
  const { a, r, p } = await setup(false);
  p.lose = true;
  await expect(
    executeAdvertRefund(actor(), a.id, r.id, dispatch, p),
  ).rejects.toHaveProperty("status", 502);
  await pool.query(
    "update public.profiles set verification_status='suspended' where id=$1",
    [actor().id],
  );
  try {
    expect(
      (
        await processReceipt(
          envelope({ ...p.result, status: "succeeded" }, "refund.created"),
        )
      ).status,
    ).toBe("processed");
    expect((await execution(r.id)).ledger_id).toBeTruthy();
    expect(p.created).toHaveLength(1);
  } finally {
    await pool.query(
      "update public.profiles set verification_status='verified' where id=$1",
      [actor().id],
    );
  }
});
it("waits for original creation proof when an asynchronous success arrives first", async () => {
  const { a, r, p } = await setup(false);
  p.lose = true;
  await expect(
    executeAdvertRefund(actor(), a.id, r.id, dispatch, p),
  ).rejects.toHaveProperty("status", 502);
  const early = await processReceipt(
    envelope({ ...p.result, status: "succeeded" }),
  );
  expect(early.status).toBe("pending");
  expect(early.error).toBe("missing_binding");
  expect((await execution(r.id)).provider_refund_id).toBeNull();
  // The database independently refuses an apparently valid observation that
  // has no original creation request proof.
  await expect(
    runtime.query(
      `insert into private.advert_refund_observations(instruction_id,event_id,fingerprint,platform_id,refund_id,intent_id,amount,currency,provider_status,provider_created,metadata_instruction,metadata_order,valid)
    values($1,$2,$3,$4,$5,$6,$7,'eur','succeeded',$8,$1,$9,true)`,
      [
        r.id,
        early.id,
        "1".repeat(64),
        platform,
        p.result.id,
        p.result.payment_intent,
        p.result.amount,
        p.result.created,
        a.id,
      ],
    ),
  ).rejects.toThrow("Refund creation request proof required");
  const created = await processReceipt(
    envelope({ ...p.result, status: "pending" }, "refund.created"),
  );
  expect(created.status).toBe("processed");
  await pool.query(
    "update private.advert_refund_events set next_attempt_at=clock_timestamp() where id=$1",
    [early.id],
  );
  await processAdvertRefundEvent(early.id);
  expect((await execution(r.id)).status).toBe("succeeded");
  expect(p.created).toHaveLength(1);
});
it("quarantines a creation event with the wrong idempotency key and preserves its immutable proof", async () => {
  const { a, r, p } = await setup(false);
  p.lose = true;
  await expect(
    executeAdvertRefund(actor(), a.id, r.id, dispatch, p),
  ).rejects.toHaveProperty("status", 502);
  const e = envelope({ ...p.result, status: "succeeded" }, "refund.created");
  e.request!.idempotency_key = "unrelated-creation-request";
  const saved = await processReceipt(e);
  expect(saved.status).toBe("review");
  expect(saved.error).toBe("event_mismatch");
  expect((await execution(r.id)).provider_refund_id).toBeNull();
  expect((await execution(r.id)).ledger_id).toBeNull();
  await expect(
    runtime.query(
      "update private.advert_refund_events set idempotency_key=$2 where id=$1",
      [saved.id, `pitchside:advert-refund:${r.id}`],
    ),
  ).rejects.toHaveProperty("code", "42501");
  await expect(
    pool.query(
      "update private.advert_refund_events set request_id='req_rewritten' where id=$1",
      [saved.id],
    ),
  ).rejects.toThrow("Refund event evidence is immutable");
  await expect(
    receive({
      ...e,
      request: {
        ...e.request,
        idempotency_key: `pitchside:advert-refund:${r.id}`,
      },
    }),
  ).rejects.toHaveProperty("status", 409);
  expect(p.created).toHaveLength(1);
});
it("quarantines mismatched amounts and cross-instruction bindings without another ledger mutation", async () => {
  const { a, r, p } = await setup();
  const bad = await processReceipt(
    envelope({ ...p.result, amount: p.result.amount + 1, status: "succeeded" }),
  );
  expect(bad.status).toBe("review");
  expect((await execution(r.id)).ledger_id).toBeNull();
  const second = await setup();
  const crossed = await processReceipt(
    envelope({
      ...p.result,
      metadata: {
        ...p.result.metadata,
        advert_refund_instruction_id: second.r.id,
      },
    }),
  );
  expect(crossed.error).toBe("event_mismatch");
  expect((await execution(second.r.id)).ledger_id).toBeNull();
  expect(
    (await deletionHolds(runtime, a.payer_id)).counts.advert_event_review,
  ).toBeGreaterThan(0);
});
it("holds unknown external refunds, stops new instructions/dispatch, and gives finance a protected actionable queue", async () => {
  const { a, r, p } = await setup(false);
  const ev = await receive(
    envelope({
      id: "re_external_" + randomUUID().replaceAll("-", ""),
      object: "refund",
      payment_intent: a.provider_object_id,
      amount: 1000,
      currency: "eur",
      status: "succeeded",
      created: Math.floor(Date.now() / 1000),
      metadata: {},
    }),
  );
  expect((await advertRefundSummary(runtime, a, true)).can_request).toBe(false);
  await expect(
    executeAdvertRefund(actor(), a.id, r.id, dispatch, p),
  ).rejects.toHaveProperty("status", 409);
  expect(p.created).toHaveLength(0);
  await expect(
    requestAdvertRefund(actor(), a.id, {
      request_id: randomUUID(),
      amount: 500,
      expected_remaining: a.amount - 1500,
      reason: "Cannot reserve over unknown external evidence",
    }),
  ).rejects.toHaveProperty("status", 409);
  await pool.query(
    "update private.advert_refund_events set attempts=5,next_attempt_at=clock_timestamp() where id=$1",
    [ev.id],
  );
  await processAdvertRefundEvent(ev.id);
  const held = await one(
    pool,
    "select * from private.advert_refund_events where id=$1",
    [ev.id],
  );
  expect(held.error).toBe("missing_execution");
  const queue = await advertEventPage(actor(), { q: ev.id, filter: "review" });
  expect(queue.items).toHaveLength(1);
  expect(queue.items[0].advert_order_id).toBe(a.id);
  const event = await one(
    pool,
    "select * from private.outbox where resource_type='advert_refund_event' and resource_id=$1",
    [ev.id],
  );
  expect(await financeNoticeContext(runtime, event, actor().id)).toMatchObject({
    href: "/finance?tab=advert_events&q=" + ev.id,
  });
  expect(await financeNoticeContext(runtime, event, a.payer_id)).toBeNull();
  const capture = await waitForNotificationCapture(event.id, actor().id);
  expect(capture.delivery.body).toContain("needs finance review");
  await pool.query(
    "update private.advert_refund_events set status='pending',next_attempt_at=clock_timestamp()+interval '1 day' where id=$1",
    [ev.id],
  );
  expect(await financeNoticeContext(runtime, event, actor().id)).toBeNull();
});
it("does not reinterpret a refund.failed envelope with a success object as successful settlement", async () => {
  const { r, p } = await setup();
  const ev = await processReceipt(
    envelope({ ...p.result, status: "succeeded" }, "refund.failed"),
  );
  expect(ev.error).toBe("event_mismatch");
  expect((await execution(r.id)).status).toBe("pending");
  expect((await execution(r.id)).ledger_id).toBeNull();
});
it("retains terminal contradictions as finance review and preserves the successful ledger", async () => {
  const { a, r, p } = await setup();
  await processReceipt(envelope({ ...p.result, status: "succeeded" }));
  const ledger = (await execution(r.id)).ledger_id;
  expect(
    (
      await processReceipt(
        envelope({ ...p.result, status: "failed" }, "refund.failed"),
      )
    ).error,
  ).toBe("terminal_conflict");
  expect((await execution(r.id)).ledger_id).toBe(ledger);
  expect((await advertRefundSummary(runtime, a, true)).refunded_amount).toBe(
    1500,
  );
  const again = await processReceipt(
    envelope({ ...p.result, status: "succeeded" }),
  );
  expect(again.status).toBe("review");
  expect((await execution(r.id)).status).toBe("review");
});
it("ignores unrelated refund metadata and never crosses into payment-intent settlement", async () => {
  const id = "re_unrelated_" + randomUUID().replaceAll("-", "");
  const ev = await receive(
    envelope({
      id,
      object: "refund",
      payment_intent: "pi_unrelated",
      amount: 250,
      currency: "eur",
      status: "succeeded",
      created: Math.floor(Date.now() / 1000),
      metadata: { private: "SECRET" },
    }),
  );
  expect(ev.status).toBe("ignored");
  expect(ev.payload).toEqual({ id });
  const unrelated = envelope(
    {
      id: "pi_unrelated",
      object: "payment_intent",
      status: "succeeded",
      amount: 250,
    },
    "payment_intent.succeeded",
  );
  expect(await receive(unrelated)).toBeUndefined();
});
it("enforces immutable event evidence, isolated browser access and observation source identity in SQL", async () => {
  const { r, p } = await setup();
  const ev = await processReceipt(
    envelope({ ...p.result, status: "succeeded" }),
  );
  await expect(
    runtime.query(
      "update private.advert_refund_events set payload='{}' where id=$1",
      [ev.id],
    ),
  ).rejects.toHaveProperty("code", "42501");
  await expect(
    runtime.query("delete from private.advert_refund_events where id=$1", [
      ev.id,
    ]),
  ).rejects.toHaveProperty("code", "42501");
  for (const role of ["anon", "authenticated"])
    expect(
      (
        await one(
          pool,
          "select has_table_privilege($1,'private.advert_refund_events','SELECT') allowed",
          [role],
        )
      ).allowed,
    ).toBe(false);
  await expect(
    runtime.query(
      "insert into private.advert_refund_observations(instruction_id,event_id,fingerprint,platform_id,refund_id,valid) values($1,$2,$3,$4,$5,false)",
      [r.id, ev.id, "0".repeat(64), platform, "re_forged"],
    ),
  ).rejects.toHaveProperty("code", "23514");
});
it("rolls back a failed projection, continues healthy events, then retries exactly once", async () => {
  const faulty = await setup(),
    healthy = await setup();
  await pool.query(
    `alter table public.payments add constraint test_refund_webhook_fault check(not(job_id='${faulty.a.job_id}'::uuid and kind='refund')) not valid`,
  );
  const fEvent = await receive(
      envelope({ ...faulty.p.result, status: "succeeded" }),
    ),
    hEvent = await receive(
      envelope({ ...healthy.p.result, status: "succeeded" }),
    );
  try {
    await processAdvertRefundEvents(100);
    expect(
      (
        await one(
          pool,
          "select status from private.advert_refund_events where id=$1",
          [hEvent.id],
        )
      ).status,
    ).toBe("processed");
    const failed = await one(
      pool,
      "select * from private.advert_refund_events where id=$1",
      [fEvent.id],
    );
    expect(failed.status).toBe("pending");
    expect(failed.attempts).toBeGreaterThan(0);
    expect((await execution(faulty.r.id)).ledger_id).toBeNull();
  } finally {
    await pool.query(
      "alter table public.payments drop constraint test_refund_webhook_fault",
    );
  }
  await pool.query(
    "update private.advert_refund_events set next_attempt_at=clock_timestamp() where id=$1",
    [fEvent.id],
  );
  await processAdvertRefundEvent(fEvent.id);
  expect((await execution(faulty.r.id)).ledger_id).toBeTruthy();
});
it("exports safe processed receipts and retains webhook evidence through real account closure and later provider failure", async () => {
  const { a, r, p } = await setup(true, "requester");
  const success = await processReceipt(
    envelope({ ...p.result, status: "succeeded" }),
  );
  const x = JSON.parse((await buildAccountExport(runtime, a.payer_id)).payload);
  expect(x.sections.advert_refund_events.map((e: any) => e.id)).toEqual([
    success.id,
  ]);
  expect(JSON.stringify(x.sections.advert_refund_events)).not.toContain(
    p.result.id,
  );
  await pool.query("update public.jobs set status='closed' where id=$1", [
    a.job_id,
  ]);
  const req = await one(
    pool,
    "insert into private.deletion_requests(user_id,status,ready_until,retention_policy) values($1,'ready',clock_timestamp()+interval '1 day',$2) returning *",
    [a.payer_id, closurePolicy.id],
  );
  closures.push(req.id);
  await startAccountClosure(a.payer_id, req.id, req.version);
  await expect
    .poll(
      async () => {
        await processAccountClosures();
        return (
          await one(
            pool,
            "select status from private.account_closures where request_id=$1",
            [req.id],
          )
        ).status;
      },
      { timeout: 15000 },
    )
    .toBe("completed");
  expect(
    (
      await one(
        pool,
        "select retention_report from private.account_closures where request_id=$1",
        [req.id],
      )
    ).retention_report.advert_refund_events,
  ).toBe(1);
  expect(
    (
      await processReceipt(
        envelope({ ...p.result, status: "failed" }, "refund.failed"),
      )
    ).status,
  ).toBe("review");
  expect((await execution(r.id)).ledger_id).toBeTruthy();
  expect(
    (
      await one(pool, "select account_state from public.profiles where id=$1", [
        a.payer_id,
      ])
    ).account_state,
  ).toBe("closed");
});
