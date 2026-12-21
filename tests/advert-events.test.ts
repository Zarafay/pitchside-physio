import { beforeAll, afterAll, afterEach, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import express from "express";
import type { Server } from "node:http";
import Stripe from "stripe";
import { pool, one, rows } from "../apps/api/src/db.ts";
import {
  advertWebhookRoutes,
  receiveAdvertEvent,
} from "../apps/api/src/payments/advert-webhook.ts";
import { processAdvertEvent } from "../apps/api/src/payments/advert-events.ts";
import { providerWebhookRoutes } from "../apps/api/src/payments/stripe-webhook.ts";
import { prepareAdvertOrder } from "../apps/api/src/payments/advert-orders.ts";
import { canReceive } from "../apps/api/src/events.ts";
import { advertPaymentNotice } from "../apps/api/src/payments/advert-notifications.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";

const secret = "whsec_local_advert_receipt_test",
  platform = "acct_advert_receipt_test";
const stripe = new Stripe("sk_test_offline_receipt_test");
const runtime = runtimePool(),
  receiptIds: string[] = [];
let f: RefundFixture, server: Server, url: string;
const actor = () => ({
  ...f.people.requester,
  auth_session_id: JSON.parse(
    Buffer.from(f.people.requester.token.split(".")[1], "base64url").toString(),
  ).session_id,
});
async function prepared() {
  const j = await one(
    pool,
    "insert into public.jobs(owner_id,payer_id,title,sport,county,venue,starts_at,arrival_at,ends_at,cover_type,status) values($1,$1,'Advert settlement QA','Rugby','Dublin','Synthetic ground',now()+interval '60 days',now()+interval '60 days',now()+interval '120 days','seasonal','awaiting_payment') returning *",
    [f.people.requester.id],
  );
  f.jobs.push(j.id);
  const result = await prepareAdvertOrder(
    actor(),
    j.id,
    { expected_cycle: 0, expected_version: j.version },
    {
      accountId: platform,
      verifyAccount: async () => {},
      createIntent: async (a) => ({
        id: `pi_advert_${a.id.replaceAll("-", "")}`,
        livemode: false,
        amount: a.amount,
        currency: a.currency,
        status: "requires_payment_method",
        metadata: { advert_order_id: a.id, job_id: a.job_id },
        client_secret: `pi_advert_${a.id.replaceAll("-", "")}_secret_TEST_PRIVATE`,
      }),
      retrieveIntent: async () => {
        throw Error("Unused");
      },
    },
  );
  return {
    j,
    a: await one(
      pool,
      "select * from private.advert_payment_orders where id=$1",
      [result.order_id],
    ),
  };
}
const readOrder = (a: any) =>
  one(pool, "select * from private.advert_payment_orders where id=$1", [a.id]);
function event(
  a: any,
  type = "payment_intent.succeeded",
  created = Math.floor(Date.now() / 1000),
  patch: any = {},
) {
  const statuses: any = {
    "payment_intent.succeeded": "succeeded",
    "payment_intent.payment_failed": "requires_payment_method",
    "payment_intent.processing": "processing",
    "payment_intent.requires_action": "requires_action",
    "payment_intent.canceled": "canceled",
  };
  return {
    id: `evt_advert_${randomUUID().replaceAll("-", "")}`,
    type,
    created,
    livemode: false,
    data: {
      object: {
        id: a.provider_object_id,
        livemode: false,
        status: statuses[type],
        amount: a.amount,
        amount_received: type === "payment_intent.succeeded" ? a.amount : 0,
        currency: a.currency,
        metadata: {
          advert_order_id: a.id,
          job_id: a.job_id,
          private_customer: "DO_NOT_STORE",
        },
        client_secret: "DO_NOT_STORE",
        billing_details: { email: "DO_NOT_STORE" },
        ...patch,
      },
    },
  };
}
const signed = (e: any) => {
  const payload = JSON.stringify(e);
  return {
    payload,
    signature: stripe.webhooks.generateTestHeaderString({ payload, secret }),
  };
};
async function receive(e: any, viaHttp = false) {
  const s = signed(e);
  if (viaHttp) {
    const r = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "stripe-signature": s.signature,
      },
      body: s.payload,
    });
    expect(r.status, await r.text()).toBe(200);
  } else
    await receiveAdvertEvent(
      Buffer.from(s.payload),
      s.signature,
      secret,
      platform,
    );
  const row = await one(
    pool,
    "select * from private.advert_provider_events where provider_event_id=$1",
    [e.id],
  );
  if (!receiptIds.includes(row.id)) receiptIds.push(row.id);
  return row;
}
async function applyEvent(e: any, viaHttp = false) {
  const row = await receive(e, viaHttp);
  await processAdvertEvent(row.id);
  return one(pool, "select * from private.advert_provider_events where id=$1", [
    row.id,
  ]);
}
async function notice(a: any, type: string) {
  return one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type=$2 order by created_at desc limit 1",
    [a.id, type],
  );
}
beforeAll(async () => {
  f = await createRefundFixture();
  const app = express();
  advertWebhookRoutes(app);
  providerWebhookRoutes(app);
  app.use(express.json());
  app.use((error: any, _req: any, res: any, _next: any) =>
    res.status(error.status || 500).json({ error: error.message }),
  );
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", r));
  url = `http://127.0.0.1:${(server.address() as any).port}/api/webhooks/stripe-adverts`;
});
afterEach(() => vi.unstubAllEnvs());
afterAll(async () => {
  if (server)
    await new Promise<void>((resolve, reject) =>
      server.close((e) => (e ? reject(e) : resolve())),
    );
  if (f) {
    const orders = await rows(
      pool,
      "delete from private.advert_payment_orders where job_id=any($1::uuid[]) returning id",
      [f.jobs],
    );
    await pool.query(
      "delete from public.payments where job_id=any($1::uuid[]) and kind='advert'",
      [f.jobs],
    );
    await cleanupRefundFixture(f, {
      resources: [...receiptIds, ...orders.map((x) => x.id)],
    });
    await pool.query(
      "delete from private.advert_provider_events where id=any($1::uuid[])",
      [receiptIds],
    );
  }
  await runtime.end();
  await pool.end();
}, 30000);

it("verifies the mounted raw HTTP callback, rejects tampering and discards private data", async () => {
  vi.stubEnv("APP_ENV", "local");
  vi.stubEnv("STRIPE_ACCOUNT_ID", platform);
  vi.stubEnv("STRIPE_ADVERT_WEBHOOK_SECRET", secret);
  const { a, j } = await prepared(),
    e = event(a),
    s = signed(e);
  const bad = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "stripe-signature": s.signature,
    },
    body: s.payload + " ",
  });
  expect(bad.status).toBe(400);
  expect(
    await one(
      pool,
      "select id from private.advert_provider_events where provider_event_id=$1",
      [e.id],
    ),
  ).toBeUndefined();
  expect((await applyEvent(e, true)).status).toBe("processed");
  expect(await readOrder(a)).toMatchObject({
    status: "published",
    provider_status: "succeeded",
  });
  expect(
    await one(
      pool,
      "select status,advert_cycle,version from public.jobs where id=$1",
      [j.id],
    ),
  ).toEqual({ status: "open", advert_cycle: 1, version: 2 });
  const receipt = await one(
    pool,
    "select * from private.advert_provider_events where provider_event_id=$1",
    [e.id],
  );
  expect(JSON.stringify(receipt)).not.toMatch(
    /DO_NOT_STORE|client_secret|billing_details|private_customer/,
  );
});
it("deduplicates identical delivery and concurrent distinct success events into one capture/publication", async () => {
  const { a, j } = await prepared(),
    e = event(a),
    r = await receive(e);
  expect((await receive(e)).id).toBe(r.id);
  const second = await receive(event(a));
  await Promise.all([processAdvertEvent(r.id), processAdvertEvent(second.id)]);
  expect(
    await rows(pool, "select id from public.payments where job_id=$1", [j.id]),
  ).toHaveLength(1);
  expect(
    await rows(
      pool,
      "select id from private.outbox where resource_id=$1 and event_type='advert.published'",
      [j.id],
    ),
  ).toHaveLength(1);
  expect(
    await rows(
      pool,
      "select id from private.outbox where resource_id=$1 and event_type='advert.payment_succeeded'",
      [a.id],
    ),
  ).toHaveLength(1);
});
it("rejects conflicting event payloads and account replays without replacing the receipt", async () => {
  const { a } = await prepared(),
    e = event(a);
  await receive(e);
  const changed = structuredClone(e);
  changed.data.object.amount++;
  const c = signed(changed),
    s = signed(e);
  await expect(
    receiveAdvertEvent(Buffer.from(c.payload), c.signature, secret, platform),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    receiveAdvertEvent(
      Buffer.from(s.payload),
      s.signature,
      secret,
      "acct_wrong",
    ),
  ).rejects.toMatchObject({ status: 409 });
});
it.each([{ livemode: true }, { account: "acct_connected" }])(
  "rejects live or connected account envelopes %j",
  async (patch) => {
    const { a } = await prepared(),
      e = { ...event(a), ...patch },
      s = signed(e);
    await expect(
      receiveAdvertEvent(Buffer.from(s.payload), s.signature, secret, platform),
    ).rejects.toMatchObject({ status: 400 });
  },
);
it.each([
  { amount: 1 },
  { currency: "usd" },
  { amount_received: 0 },
  { status: "processing" },
  { metadata: { advert_order_id: randomUUID(), job_id: randomUUID() } },
])("quarantines mismatched signed evidence %j", async (patch) => {
  const { a, j } = await prepared();
  expect((await applyEvent(event(a, undefined, undefined, patch))).error).toBe(
    "event_mismatch",
  );
  expect((await readOrder(a)).status).toBe("review_required");
  expect(
    await rows(pool, "select id from public.payments where job_id=$1", [j.id]),
  ).toHaveLength(0);
  expect(
    (await one(pool, "select status from public.jobs where id=$1", [j.id]))
      .status,
  ).toBe("awaiting_payment");
});
it("waits for an immutable binding when an event arrives before checkout preparation finishes", async () => {
  const j = await one(
    pool,
    "insert into public.jobs(owner_id,payer_id,title,sport,county,venue,starts_at,arrival_at,ends_at,cover_type,status) values($1,$1,'Early advert event','Rugby','Dublin','Synthetic',now()+interval '60 days',now()+interval '60 days',now()+interval '120 days','seasonal','awaiting_payment') returning *",
    [f.people.requester.id],
  );
  f.jobs.push(j.id);
  let early: any;
  await prepareAdvertOrder(
    actor(),
    j.id,
    { expected_cycle: 0, expected_version: 1 },
    {
      accountId: platform,
      verifyAccount: async () => {},
      createIntent: async (a) => {
        const pi = `pi_early_${a.id.replaceAll("-", "")}`;
        early = await applyEvent(event({ ...a, provider_object_id: pi }));
        expect(early.status).toBe("pending");
        expect(early.error).toBe("missing_binding");
        return {
          id: pi,
          livemode: false,
          amount: a.amount,
          currency: a.currency,
          status: "succeeded",
          metadata: { advert_order_id: a.id, job_id: a.job_id },
          client_secret: null,
        };
      },
      retrieveIntent: async () => {
        throw Error("Unused");
      },
    },
  );
  await pool.query(
    "update private.advert_provider_events set next_attempt_at=clock_timestamp() where id=$1",
    [early.id],
  );
  await processAdvertEvent(early.id);
  expect(
    (
      await one(
        pool,
        "select * from private.advert_payment_orders where job_id=$1",
        [j.id],
      )
    ).status,
  ).toBe("published");
});
it("ignores older failure states, accepts a subsequent capture, and never undoes that capture", async () => {
  const { a } = await prepared(),
    t = Math.floor(Date.now() / 1000);
  await applyEvent(event(a, "payment_intent.processing", t));
  expect(
    (await applyEvent(event(a, "payment_intent.payment_failed", t - 2))).status,
  ).toBe("ignored");
  expect(await notice(a, "advert.payment_failed")).toBeUndefined();
  await applyEvent(event(a, "payment_intent.succeeded", t + 1));
  expect(
    (await applyEvent(event(a, "payment_intent.payment_failed", t + 2))).status,
  ).toBe("ignored");
  expect((await readOrder(a)).status).toBe("published");
});
it("holds same-second contradictory nonterminal events instead of guessing an order", async () => {
  const { a, j } = await prepared(),
    t = Math.floor(Date.now() / 1000);
  await applyEvent(event(a, "payment_intent.processing", t));
  expect(
    (await applyEvent(event(a, "payment_intent.payment_failed", t))).error,
  ).toBe("event_order_ambiguous");
  await applyEvent(event(a, "payment_intent.succeeded", t + 1));
  expect(await readOrder(a)).toMatchObject({
    status: "review_required",
    review_reason: "late_capture",
  });
  expect(
    (await one(pool, "select status from public.jobs where id=$1", [j.id]))
      .status,
  ).toBe("awaiting_payment");
  expect(
    await rows(pool, "select id from public.payments where job_id=$1", [j.id]),
  ).toHaveLength(1);
});
it.each(["closed", "version", "owner", "end"])(
  "retains late money but never publishes a changed advert: %s",
  async (change) => {
    const { a, j } = await prepared();
    if (change === "closed")
      await pool.query("update public.jobs set status='closed' where id=$1", [
        j.id,
      ]);
    if (change === "version")
      await pool.query("update public.jobs set version=version+1 where id=$1", [
        j.id,
      ]);
    if (change === "owner")
      await pool.query("update public.jobs set owner_id=$2 where id=$1", [
        j.id,
        f.people.practitioner.id,
      ]);
    if (change === "end")
      await pool.query(
        "update public.jobs set starts_at=now()-interval '2 days',arrival_at=now()-interval '2 days',ends_at=now()-interval '1 day' where id=$1",
        [j.id],
      );
    expect((await applyEvent(event(a))).error).toBe("late_capture");
    expect(await readOrder(a)).toMatchObject({
      status: "review_required",
      review_reason: "late_capture",
      published_at: null,
    });
    expect(
      (
        await one(pool, "select advert_cycle from public.jobs where id=$1", [
          j.id,
        ])
      ).advert_cycle,
    ).toBe(0);
    expect(
      (await notice(a, "advert.payment_succeeded")).metadata.published,
    ).toBe(false);
  },
);
it("captures payer failure email, hides stale notices after success and preserves original-payer receipts after ownership changes", async () => {
  const { a, j } = await prepared(),
    t = Math.floor(Date.now() / 1000);
  await applyEvent(event(a, "payment_intent.payment_failed", t));
  const failed = await notice(a, "advert.payment_failed"),
    capture = await waitForNotificationCapture(
      failed.id,
      f.people.requester.id,
    );
  expect(capture.delivery.body).toContain("unsuccessful");
  expect(
    await canReceive(pool, { ...capture.delivery, event_id: failed.id }),
  ).toBe(true);
  const check = async (id: string, expected: boolean) => {
    const headers = { authorization: `Bearer ${f.people.requester.token}` };
    const r = await fetch(
      `${process.env.SUPABASE_URL}/rest/v1/notifications?event_id=eq.${id}&select=id`,
      { headers: { ...headers, apikey: process.env.SUPABASE_ANON_KEY! } },
    );
    expect(r.status).toBe(200);
    expect(await r.json()).toHaveLength(expected ? 1 : 0);
    const api = await fetch("http://127.0.0.1:4100/api/v1/notifications", {
      headers,
    });
    expect(api.status).toBe(200);
    expect((await api.json()).some((n: any) => n.event_id === id)).toBe(
      expected,
    );
  };
  await check(failed.id, true);
  await applyEvent(event(a, "payment_intent.succeeded", t + 1));
  expect(
    await canReceive(pool, { ...capture.delivery, event_id: failed.id }),
  ).toBe(false);
  await check(failed.id, false);
  const success = await notice(a, "advert.payment_succeeded"),
    sent = await waitForNotificationCapture(success.id, f.people.requester.id);
  expect(sent.delivery.body).toContain("€49.00");
  await pool.query("update public.jobs set owner_id=$2 where id=$1", [
    j.id,
    f.people.practitioner.id,
  ]);
  expect(
    await advertPaymentNotice(pool, success, f.people.requester.id),
  ).toMatchObject({ href: `/advert-payments/${a.id}` });
  expect(
    await advertPaymentNotice(pool, success, f.people.practitioner.id),
  ).toBeNull();
  await check(success.id, true);
  await pool.query(
    "update public.profiles set verification_status='suspended' where id=$1",
    [f.people.requester.id],
  );
  try {
    expect(
      await canReceive(pool, { ...sent.delivery, event_id: success.id }),
    ).toBe(false);
    expect(
      await advertPaymentNotice(pool, success, f.people.requester.id),
    ).toBeNull();
  } finally {
    await pool.query(
      "update public.profiles set verification_status='verified' where id=$1",
      [f.people.requester.id],
    );
  }
}, 30000);
it("keeps cancelled orders terminal and immutable financial receipts protected from runtime/browser mutation", async () => {
  const { a } = await prepared(),
    t = Math.floor(Date.now() / 1000);
  await applyEvent(event(a, "payment_intent.canceled", t));
  expect((await readOrder(a)).status).toBe("cancelled");
  await applyEvent(event(a, "payment_intent.processing", t + 1));
  expect((await readOrder(a)).status).toBe("cancelled");
  await applyEvent(event(a, "payment_intent.succeeded", t + 2));
  const current = await readOrder(a);
  expect(current.paid_ledger_id).toBeTruthy();
  expect(current.status).toBe("review_required");
  await expect(
    runtime.query(
      "update private.advert_payment_orders set captured_at=null,paid_ledger_id=null where id=$1",
      [a.id],
    ),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    runtime.query(
      "update private.advert_provider_events set payload='{}' where id=$1",
      [receiptIds.at(-1)],
    ),
  ).rejects.toMatchObject({ code: "42501" });
  const access = await one(
    pool,
    "select has_table_privilege('anon','private.advert_provider_events','SELECT') anon,has_table_privilege('authenticated','private.advert_provider_events','SELECT') browser",
  );
  expect(access).toEqual({ anon: false, browser: false });
});
it("rolls back on a conflicting capture ledger and processes successfully only after reconciliation", async () => {
  const { a, j } = await prepared(),
    r = await receive(event(a));
  const key = `stripe_test:advert:${platform}:${a.provider_object_id}:captured`;
  await pool.query(
    "insert into public.payments(job_id,payer_id,kind,amount,status,provider,idempotency_key) values($1,$2,'advert',1,'paid','stripe_test',$3)",
    [j.id, a.payer_id, key],
  );
  await expect(processAdvertEvent(r.id)).rejects.toMatchObject({ status: 409 });
  expect((await readOrder(a)).captured_at).toBeNull();
  expect(await notice(a, "advert.payment_succeeded")).toBeUndefined();
  expect(
    (
      await one(pool, "select advert_cycle from public.jobs where id=$1", [
        j.id,
      ])
    ).advert_cycle,
  ).toBe(0);
  await pool.query("delete from public.payments where idempotency_key=$1", [
    key,
  ]);
  await processAdvertEvent(r.id);
  expect((await readOrder(a)).status).toBe("published");
});

it("keeps an unmatched signed event durable and escalates after bounded binding retries", async () => {
  const e = event({
    id: randomUUID(),
    job_id: randomUUID(),
    provider_object_id: `pi_unknown_${randomUUID().replaceAll("-", "")}`,
    amount: 4900,
    currency: "eur",
  });
  const r = await receive(e);
  for (let i = 0; i < 6; i++) {
    await pool.query(
      "update private.advert_provider_events set next_attempt_at=clock_timestamp() where id=$1",
      [r.id],
    );
    await processAdvertEvent(r.id);
  }
  expect(
    await one(
      pool,
      "select status,error,attempts from private.advert_provider_events where id=$1",
      [r.id],
    ),
  ).toMatchObject({ status: "review", error: "missing_binding", attempts: 5 });
  const alerts = await rows(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='finance.reconciliation_mismatch'",
    [r.id],
  );
  expect(alerts).toHaveLength(1);
  expect(alerts[0].recipient_ids).toContain(f.people.admin.id);
  expect(alerts[0].recipient_ids).not.toContain(f.people.requester.id);
});

it("does not accept another platform's signed receipt for a bound order", async () => {
  const { a } = await prepared(),
    e = event(a),
    s = signed(e);
  await receiveAdvertEvent(
    Buffer.from(s.payload),
    s.signature,
    secret,
    "acct_another_platform",
  );
  const r = await one(
    pool,
    "select * from private.advert_provider_events where provider_event_id=$1",
    [e.id],
  );
  receiptIds.push(r.id);
  await processAdvertEvent(r.id);
  expect(await readOrder(a)).toMatchObject({
    status: "review_required",
    captured_at: null,
    review_reason: "event_mismatch",
  });
});

it("renews an expired paid cycle once using the snapshotted duration and deadline", async () => {
  const { a, j } = await prepared();
  await applyEvent(event(a));
  await pool.query(
    "update public.jobs set status='expired',advert_expires_at=now()-interval '1 day',application_deadline=now()-interval '1 day' where id=$1",
    [j.id],
  );
  const current = await one(pool, "select * from public.jobs where id=$1", [
    j.id,
  ]);
  const cutoff = new Date(Date.now() + 10 * 86400000).toISOString();
  const p = await prepareAdvertOrder(
    actor(),
    j.id,
    {
      expected_cycle: 1,
      expected_version: current.version,
      requested_application_deadline: cutoff,
    },
    {
      accountId: platform,
      verifyAccount: async () => {},
      retrieveIntent: async () => {
        throw Error("Unused");
      },
      createIntent: async (a) => {
        const id = "pi_renew_" + a.id.replaceAll("-", "");
        return {
          id,
          livemode: false,
          status: "requires_payment_method",
          amount: a.amount,
          currency: a.currency,
          metadata: { advert_order_id: a.id, job_id: a.job_id },
          client_secret: id + "_secret_TEST",
        };
      },
    },
  );
  const second = await one(
    pool,
    "select * from private.advert_payment_orders where id=$1",
    [p.order_id],
  );
  await applyEvent(event(second));
  await applyEvent(event(second));
  const result = await one(pool, "select * from public.jobs where id=$1", [
    j.id,
  ]);
  expect(result.advert_cycle).toBe(2);
  expect(result.version).toBe(3);
  expect(result.application_deadline.toISOString()).toBe(cutoff);
  const receipt = await readOrder(second);
  expect(+result.advert_expires_at - +receipt.published_at).toBe(30 * 86400000);
  expect(
    await rows(
      pool,
      "select id from private.outbox where resource_id=$1 and event_type='advert.renewed'",
      [j.id],
    ),
  ).toHaveLength(1);
  expect(
    await rows(pool, "select id from public.payments where job_id=$1", [j.id]),
  ).toHaveLength(2);
});

it("suppresses superseded failure notices before fanout and keeps a capture from a suspended payer for review", async () => {
  const { a, j } = await prepared(),
    t = Math.floor(Date.now() / 1000);
  await applyEvent(event(a, "payment_intent.payment_failed", t));
  const failed = await notice(a, "advert.payment_failed");
  await applyEvent(event(a, "payment_intent.processing", t + 1));
  expect(await advertPaymentNotice(pool, failed, a.payer_id)).toBeNull();
  await pool.query(
    "update public.profiles set verification_status='suspended' where id=$1",
    [a.payer_id],
  );
  try {
    await applyEvent(event(a, "payment_intent.succeeded", t + 2));
    expect(await readOrder(a)).toMatchObject({
      status: "review_required",
      published_at: null,
    });
    expect(
      (await one(pool, "select status from public.jobs where id=$1", [j.id]))
        .status,
    ).toBe("awaiting_payment");
  } finally {
    await pool.query(
      "update public.profiles set verification_status='verified' where id=$1",
      [a.payer_id],
    );
  }
});

it("routes advert events from the general webhook to the advert inbox and ignores unrelated booking intents on the advert endpoint", async () => {
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", secret);
  vi.stubEnv("STRIPE_ACCOUNT_ID", platform);
  vi.stubEnv("APP_ENV", "local");
  vi.stubEnv("STRIPE_ADVERT_WEBHOOK_SECRET", secret);
  const { a } = await prepared(),
    e = event(a),
    s = signed(e);
  const r = await fetch(url.replace("/stripe-adverts", "/stripe"), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "stripe-signature": s.signature,
    },
    body: s.payload,
  });
  expect(r.status, await r.text()).toBe(200);
  const saved = await one(
    pool,
    "select * from private.advert_provider_events where provider_event_id=$1",
    [e.id],
  );
  receiptIds.push(saved.id);
  expect(
    await one(pool, "select id from private.provider_events where id=$1", [
      e.id,
    ]),
  ).toBeUndefined();
  await processAdvertEvent(saved.id);
  expect((await readOrder(a)).status).toBe("published");
  const booking = event(
    { ...a, provider_object_id: "pi_booking_unrelated" },
    undefined,
    undefined,
    { metadata: { booking_id: randomUUID() } },
  );
  const ignored = await receive(booking, true);
  expect(ignored.status).toBe("ignored");
  expect(
    await rows(pool, "select id from private.outbox where resource_id=$1", [
      ignored.id,
    ]),
  ).toHaveLength(0);
});
