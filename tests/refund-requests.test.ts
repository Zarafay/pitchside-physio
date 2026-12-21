import { beforeAll, afterAll, afterEach, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { parse } from "dotenv";
import pg from "pg";
import Stripe from "stripe";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import {
  requestRefund,
  refundRequests,
  claimRefund,
  completeRefund,
  failRefund,
  dispatchRefunds,
  retryRefund,
  refundRequestContext,
  StripeRefundProvider,
  type RefundResult,
  type RefundProvider,
} from "../apps/api/src/payments/refund-requests.ts";
import { receiveProviderEvent } from "../apps/api/src/payments/stripe-webhook.ts";
import { processProviderEvents } from "../apps/api/src/payments/provider-events.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import {
  createRefundFixture,
  paidRefundBooking,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
let f: RefundFixture;
const signing = new Stripe("sk_test_offline_refund_signature");
const input = (amount = 5000, remaining = 17500) => ({
  request_id: randomUUID(),
  amount,
  expected_remaining: remaining,
  reason: "Synthetic refund authorized for local verification.",
});
const snapshot = (id: string) =>
  one(pool, "select * from private.refund_requests where id=$1", [id]);
async function queued(amount = 5000) {
  const b = await paidRefundBooking(f),
    v = input(amount);
  const r = await requestRefund(f.people.admin, b.b.id, v);
  return { ...b, v, r };
}
function result(r: any, patch: any = {}): RefundResult {
  return {
    id: `re_local_${r.id.replaceAll("-", "")}`,
    payment_intent: r.payment_intent,
    amount: r.amount,
    currency: "eur",
    status: "pending",
    metadata: { pitchside_refund_request: r.id },
    ...patch,
  };
}
function provider(patch: Partial<RefundProvider> = {}): RefundProvider {
  return {
    accountId: "acct_refund_offline",
    verifyAccount: async () => {},
    createRefund: async (r) => result(r),
    retrieveRefund: async () => {
      throw new Error("Unexpected retrieval");
    },
    ...patch,
  };
}
async function event(b: any, refund: RefundResult, type = "refund.updated") {
  const e = {
    id: `evt_refund_${randomUUID().replaceAll("-", "")}`,
    object: "event",
    type,
    created: Math.floor(Date.now() / 1000),
    livemode: false,
    data: { object: { object: "refund", ...refund } },
  };
  f.events.push(e.id);
  const raw = JSON.stringify(e),
    secret = process.env.STRIPE_WEBHOOK_SECRET!;
  await receiveProviderEvent(
    Buffer.from(raw),
    signing.webhooks.generateTestHeaderString({ payload: raw, secret }),
    secret,
  );
  await processProviderEvents();
}
async function api(path: string, who = "admin", method = "GET", body?: any) {
  const r = await fetch("http://127.0.0.1:4100/api/v1" + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(f.people[who]?.token
        ? { Authorization: `Bearer ${f.people[who].token}` }
        : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, data: await r.json() };
}
beforeAll(() => waitForSharedIPBudget({ api: 100, auth: 6, mfa: 3 }), 65000);
beforeAll(async () => {
  f = await createRefundFixture();
}, 30000);
afterEach(async () => {
  vi.unstubAllEnvs();
  if (f)
    await pool.query(
      "update private.refund_requests set status='held',claim_token=null,lease_until=null,error='qa_fixture_idle' where booking_id=any($1::uuid[]) and status in('queued','dispatching','submitted')",
      [f.bookings],
    );
});
afterAll(async () => {
  if (f) await cleanupRefundFixture(f);
  await pool.end();
}, 30000);

it("keeps provider dispatch disabled by default without contacting the provider", async () => {
  vi.stubEnv("STRIPE_REFUNDS_ENABLED", "false");
  const network = vi.spyOn(globalThis, "fetch");
  expect(await dispatchRefunds()).toBe(false);
  expect(network).not.toHaveBeenCalled();
  network.mockRestore();
});
it("uses the actual Stripe SDK with a stable key, exact minor units and minimal metadata", async () => {
  vi.stubEnv("STRIPE_REFUNDS_ENABLED", "true");
  vi.stubEnv("PAYMENT_PROVIDER", "stripe_test");
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_offline");
  vi.stubEnv("STRIPE_ACCOUNT_ID", "acct_refund_offline");
  const calls: any[] = [];
  const r = { id: randomUUID(), payment_intent: "pi_offline", amount: 5000 };
  const client = Stripe.createFetchHttpClient(async (url, init) => {
    calls.push({
      url: String(url),
      headers: new Headers(init?.headers),
      body: new URLSearchParams(String(init?.body)),
    });
    return new Response(
      JSON.stringify(
        String(url).endsWith("/account")
          ? { id: "acct_refund_offline" }
          : result(r),
      ),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  });
  const sdk = new StripeRefundProvider(client);
  await sdk.verifyAccount();
  await sdk.createRefund(r);
  await sdk.createRefund(r);
  await sdk.retrieveRefund(result(r).id);
  expect(calls[0].url).toBe("https://api.stripe.com/v1/account");
  expect(calls[1].url).toBe("https://api.stripe.com/v1/refunds");
  expect(calls[1].body.get("amount")).toBe("5000");
  expect(calls[1].body.get("payment_intent")).toBe(r.payment_intent);
  expect(calls[1].body.get("metadata[pitchside_refund_request]")).toBe(r.id);
  expect(calls[1].headers.get("Idempotency-Key")).toBe(
    `pitchside:refund:${r.id}`,
  );
  expect(calls[2].headers.get("Idempotency-Key")).toBe(
    calls[1].headers.get("Idempotency-Key"),
  );
  expect(calls[1].body.has("reason")).toBe(false);
  expect(calls[1].headers.has("Stripe-Account")).toBe(false);
  expect(calls[3].url).toContain(`/v1/refunds/${result(r).id}`);
});
it("serializes concurrent duplicate instructions and reserves one unresolved request per booking", async () => {
  const b = await paidRefundBooking(f),
    v = input();
  const r = await Promise.all([
    requestRefund(f.people.admin, b.b.id, v),
    requestRefund(f.people.admin, b.b.id, v),
  ]);
  expect(r[0].id).toBe(r[1].id);
  expect(
    await rows(
      pool,
      "select * from private.refund_requests where booking_id=$1",
      [b.b.id],
    ),
  ).toHaveLength(1);
  expect(
    await rows(
      pool,
      "select * from private.outbox where resource_id=$1 and event_type='refund.requested'",
      [b.b.id],
    ),
  ).toHaveLength(1);
  await expect(
    requestRefund(f.people.admin, b.b.id, input()),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    requestRefund(f.people.admin, b.b.id, { ...v, amount: 6000 }),
  ).rejects.toMatchObject({ status: 409 });
  expect(
    await one(
      pool,
      "select status,payment_status,payout_status from public.bookings where id=$1",
      [b.b.id],
    ),
  ).toEqual({
    status: "disputed",
    payment_status: "paid",
    payout_status: "paused",
  });
});
it("rejects stale amounts, simulator payments and already settled practitioner payouts", async () => {
  const b = await paidRefundBooking(f);
  await expect(
    requestRefund(f.people.admin, b.b.id, input(18000)),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    requestRefund(f.people.admin, b.b.id, input(5000, 16000)),
  ).rejects.toMatchObject({ status: 409 });
  await pool.query(
    "update public.bookings set payment_provider='local_simulator' where id=$1",
    [b.b.id],
  );
  await expect(
    requestRefund(f.people.admin, b.b.id, input()),
  ).rejects.toMatchObject({ status: 409 });
  await pool.query(
    "update public.bookings set payment_provider='stripe_test',payout_status='paid' where id=$1",
    [b.b.id],
  );
  expect((await refundRequests(b.b.id)).can_request).toBe(false);
  await expect(
    requestRefund(f.people.admin, b.b.id, input()),
  ).rejects.toMatchObject({ status: 409 });
});
it("subtracts provider-pending refunds from the current available capture", async () => {
  const b = await paidRefundBooking(f),
    r = result({
      id: randomUUID(),
      payment_intent: b.a.provider_object_id,
      amount: 4000,
    });
  await event(b, r, "refund.created");
  const c = await refundRequests(b.b.id);
  expect(c.refundable_amount).toBe(13500);
  expect(c.provider_pending_amount).toBe(4000);
  await expect(
    requestRefund(f.people.admin, b.b.id, input(14000, 13500)),
  ).rejects.toMatchObject({ status: 409 });
  await requestRefund(f.people.admin, b.b.id, input(3000, 13500));
});
it("sends only one create under concurrent dispatch and does not settle from an HTTP success response", async () => {
  const q = await queued(),
    create = vi.fn(async (r) => result(r, { status: "succeeded" }));
  await Promise.all([
    dispatchRefunds(provider({ createRefund: create })),
    dispatchRefunds(provider({ createRefund: create })),
  ]);
  expect(create).toHaveBeenCalledTimes(1);
  expect((await snapshot(q.r.id)).status).toBe("submitted");
  expect(
    (
      await one(
        pool,
        "select payment_status from public.bookings where id=$1",
        [q.b.id],
      )
    ).payment_status,
  ).toBe("paid");
  expect(
    await rows(
      pool,
      "select id from public.payments where booking_id=$1 and kind='refund'",
      [q.b.id],
    ),
  ).toHaveLength(0);
});
it("reconciles a webhook that beats a lost create response without a second refund", async () => {
  const q = await queued(),
    objects = new Map<string, RefundResult>(),
    ids: string[] = [];
  let first = true;
  const p = provider({
    async createRefund(r) {
      ids.push(r.id);
      let value = objects.get(r.id);
      if (!value) {
        value = result(r, { status: "succeeded" });
        objects.set(r.id, value);
      }
      if (first) {
        first = false;
        await event(q, value);
        throw new Error("Synthetic lost response");
      }
      return value;
    },
  });
  await dispatchRefunds(p);
  expect((await snapshot(q.r.id)).status).toBe("queued");
  await pool.query(
    "update private.refund_requests set next_attempt_at=now() where id=$1",
    [q.r.id],
  );
  await dispatchRefunds(p);
  expect(ids).toEqual([q.r.id, q.r.id]);
  expect(objects.size).toBe(1);
  expect((await snapshot(q.r.id)).status).toBe("succeeded");
  expect(
    await rows(
      pool,
      "select id from public.payments where booking_id=$1 and kind='refund'",
      [q.b.id],
    ),
  ).toHaveLength(1);
  expect(
    await one(
      pool,
      "select status,payment_status,payout_status from public.bookings where id=$1",
      [q.b.id],
    ),
  ).toEqual({
    status: "disputed",
    payment_status: "partially_refunded",
    payout_status: "paused",
  });
});
it("settles full refunds exactly once from verified events and never auto-resolves cover", async () => {
  const q = await queued(17500);
  const r = await transaction((db) => claimRefund(db, "acct_refund_offline"));
  const response = result(r);
  await completeRefund(r, response);
  await event(q, { ...response, status: "succeeded" });
  await event(q, { ...response, status: "succeeded" });
  expect((await snapshot(q.r.id)).status).toBe("succeeded");
  expect(
    await rows(
      pool,
      "select id from public.payments where booking_id=$1 and kind='refund'",
      [q.b.id],
    ),
  ).toHaveLength(1);
  expect((await refundRequests(q.b.id)).refundable_amount).toBe(0);
  expect(
    await one(
      pool,
      "select status,payment_status from public.bookings where id=$1",
      [q.b.id],
    ),
  ).toEqual({ status: "disputed", payment_status: "refunded" });
  expect(
    (
      await one(pool, "select status from public.cases where id=$1", [
        r.case_id,
      ])
    ).status,
  ).not.toBe("resolved");
});
it("records a verified failed refund and allows a separately authorized new request", async () => {
  const q = await queued();
  const r = await transaction((db) => claimRefund(db, "acct_refund_offline")),
    response = result(r);
  await completeRefund(r, response);
  await event(q, { ...response, status: "failed" }, "refund.failed");
  expect((await snapshot(q.r.id)).status).toBe("failed");
  const next = await requestRefund(f.people.admin, q.b.id, input());
  expect(next.id).not.toBe(r.id);
  expect((await refundRequests(q.b.id)).refunded_amount).toBe(0);
});
it("holds changed authority and permits an explicit current-admin reauthorization", async () => {
  const q = await queued();
  try {
    await pool.query("update public.profiles set is_admin=false where id=$1", [
      f.people.admin.id,
    ]);
    const create = vi.fn();
    expect(await dispatchRefunds(provider({ createRefund: create }))).toBe(
      false,
    );
    expect(create).not.toHaveBeenCalled();
    expect((await snapshot(q.r.id)).error).toBe(
      "requesting_admin_no_longer_authorized",
    );
  } finally {
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      f.people.admin.id,
    ]);
  }
  await retryRefund(
    f.people.admin,
    q.r.id,
    "Current administrator reviewed and reauthorized the same amount.",
  );
  expect((await snapshot(q.r.id)).revision).toBe(2);
});
it("preserves account binding and does not send an instruction through a changed account", async () => {
  const q = await queued();
  await transaction((db) => claimRefund(db, "acct_refund_offline"));
  await pool.query(
    "update private.refund_requests set status='queued',claim_token=null,lease_until=null where id=$1",
    [q.r.id],
  );
  const create = vi.fn();
  await dispatchRefunds(
    provider({ accountId: "acct_other", createRefund: create }),
  );
  expect(create).not.toHaveBeenCalled();
  expect((await snapshot(q.r.id)).error).toBe("provider_account_changed");
});
it("keeps refund dispatch on the original checkout account before its first claim", async () => {
  const q = await queued();
  await pool.query(
    "update private.payment_attempts set provider_account_id='acct_original_checkout' where id=$1",
    [q.a.id],
  );
  const create = vi.fn();
  await dispatchRefunds(provider({ createRefund: create }));
  expect(create).not.toHaveBeenCalled();
  expect((await snapshot(q.r.id)).error).toBe("provider_account_changed");
});
it("bounds transient failures, sanitizes errors and holds expired ambiguous create retries", async () => {
  const q = await queued();
  const p = provider({
    createRefund: async () => {
      throw new Error("sk_test_secret_do_not_store");
    },
  });
  for (let n = 0; n < 5; n++) {
    await pool.query(
      "update private.refund_requests set next_attempt_at=now() where id=$1",
      [q.r.id],
    );
    await dispatchRefunds(p);
  }
  expect(await snapshot(q.r.id)).toMatchObject({
    status: "held",
    failures: 5,
    error: "provider_response_uncertain",
  });
  expect(
    await rows(
      pool,
      "select id from private.outbox where event_type='refund.request_held' and metadata->>'refund_request_id'=$1",
      [q.r.id],
    ),
  ).toHaveLength(1);
  await pool.query(
    "update private.refund_requests set first_attempt_at=now()-interval '21 hours' where id=$1",
    [q.r.id],
  );
  await expect(
    retryRefund(
      f.people.admin,
      q.r.id,
      "Retry the exact original request without changing its money.",
    ),
  ).rejects.toMatchObject({ status: 409 });
  await pool.query(
    "update private.refund_requests set status='queued',next_attempt_at=now() where id=$1",
    [q.r.id],
  );
  const create = vi.fn();
  await dispatchRefunds(provider({ createRefund: create }));
  expect(create).not.toHaveBeenCalled();
  expect((await snapshot(q.r.id)).error).toBe("idempotency_window_expired");
});
it("retrieves a known provider refund after the create retry window rather than creating another", async () => {
  const q = await queued(),
    r = await transaction((db) => claimRefund(db, "acct_refund_offline")),
    response = result(r);
  await completeRefund(r, response);
  await pool.query(
    "update private.refund_requests set status='held',first_attempt_at=now()-interval '2 days' where id=$1",
    [q.r.id],
  );
  await retryRefund(
    f.people.admin,
    q.r.id,
    "Reconcile only the provider refund already attached to this request.",
  );
  const create = vi.fn(),
    retrieve = vi.fn(async () => response);
  await dispatchRefunds(
    provider({ createRefund: create, retrieveRefund: retrieve }),
  );
  expect(create).not.toHaveBeenCalled();
  expect(retrieve).toHaveBeenCalledExactlyOnceWith(response.id);
});
it("reconciles an expired ambiguous request by verified lookup without issuing another refund", async () => {
  const q = await queued(),
    r = await transaction((db) => claimRefund(db, "acct_refund_offline")),
    response = result(r, { status: "succeeded" });
  await pool.query(
    "update private.refund_requests set status='held',claim_token=null,lease_until=null,first_attempt_at=now()-interval '2 days' where id=$1",
    [r.id],
  );
  await retryRefund(
    f.people.admin,
    r.id,
    "Reconcile the original provider object from the account history.",
    response.id,
  );
  expect((await snapshot(r.id)).provider_refund_id).toBeNull();
  await event(q, response);
  // A candidate supplied by an administrator cannot bind a provider receipt.
  expect((await snapshot(r.id)).status).toBe("queued");
  const create = vi.fn(),
    retrieve = vi.fn(async () => response);
  await dispatchRefunds(
    provider({ createRefund: create, retrieveRefund: retrieve }),
  );
  expect(create).not.toHaveBeenCalled();
  expect(retrieve).toHaveBeenCalledExactlyOnceWith(response.id);
  expect(await snapshot(r.id)).toMatchObject({
    status: "succeeded",
    provider_refund_id: response.id,
  });
  expect((await refundRequests(q.b.id)).refunded_amount).toBe(5000);
});
it("holds an unrelated reconciliation candidate without promoting its identifier", async () => {
  const q = await queued(),
    r = await transaction((db) => claimRefund(db, "acct_refund_offline")),
    response = result(r, {
      metadata: { pitchside_refund_request: randomUUID() },
    });
  await pool.query(
    "update private.refund_requests set status='held',claim_token=null,lease_until=null,first_attempt_at=now()-interval '2 days' where id=$1",
    [r.id],
  );
  await retryRefund(
    f.people.admin,
    r.id,
    "Check this candidate without creating a further provider refund.",
    response.id,
  );
  const create = vi.fn(),
    retrieve = vi.fn(async () => response);
  await dispatchRefunds(
    provider({ createRefund: create, retrieveRefund: retrieve }),
  );
  expect(create).not.toHaveBeenCalled();
  expect(retrieve).toHaveBeenCalledExactlyOnceWith(response.id);
  expect(await snapshot(r.id)).toMatchObject({
    status: "held",
    provider_refund_id: null,
    error: "unexpected_provider_refund",
  });
  expect((await refundRequests(q.b.id)).refunded_amount).toBe(0);
});
it("rejects stale workers and holds mismatched provider data without money entries", async () => {
  const q = await queued(),
    old = await transaction((db) => claimRefund(db, "acct_refund_offline"));
  await pool.query(
    "update private.refund_requests set lease_until=now()-interval '1 second' where id=$1",
    [q.r.id],
  );
  const next = await transaction((db) =>
    claimRefund(db, "acct_refund_offline"),
  );
  expect(next.claim_token).not.toBe(old.claim_token);
  expect(await completeRefund(old, result(old))).toBe(false);
  await failRefund(old);
  expect((await snapshot(q.r.id)).failures).toBe(0);
  expect(await completeRefund(next, result(next, { amount: 1 }))).toBe(false);
  expect((await snapshot(q.r.id)).error).toBe("unexpected_provider_refund");
});
it("rolls back a response mapping when the lease expires during the audit write", async () => {
  const q = await queued(),
    r = await transaction((db) => claimRefund(db, "acct_refund_offline")),
    locker = await pool.connect();
  await pool.query(
    "update private.refund_requests set lease_until=clock_timestamp()+interval '180 milliseconds' where id=$1",
    [q.r.id],
  );
  await locker.query("begin");
  await locker.query("lock table private.audit in share mode");
  const release = setTimeout(() => void locker.query("commit"), 350);
  try {
    await expect(completeRefund(r, result(r))).rejects.toMatchObject({
      status: 409,
    });
  } finally {
    clearTimeout(release);
    await locker.query("rollback");
    locker.release();
  }
  expect((await snapshot(q.r.id)).provider_refund_id).toBeNull();
  expect((await snapshot(q.r.id)).status).toBe("dispatching");
});
it("supports complete refund history through stable microsecond cursors", async () => {
  const q = await queued(),
    r = await snapshot(q.r.id);
  await pool.query(
    "update private.refund_requests set status='failed',provider_refund_id='re_history_original' where id=$1",
    [r.id],
  );
  for (let n = 0; n < 44; n++)
    await pool.query(
      "insert into private.refund_requests(id,booking_id,attempt_id,case_id,requested_by,authorized_by,amount,currency,reason,status,provider_refund_id,created_at) values($1,$2,$3,$4,$5,$5,1,'eur','Historical synthetic failed refund','failed',$6,'2020-01-01'::timestamptz+($7*interval '1 microsecond'))",
      [
        randomUUID(),
        r.booking_id,
        r.attempt_id,
        r.case_id,
        r.requested_by,
        `re_history_${randomUUID().replaceAll("-", "")}`,
        n,
      ],
    );
  const seen: string[] = [];
  let before: string | undefined;
  do {
    const page = await refundRequests(q.b.id, before);
    seen.push(...page.requests.map((x) => x.id));
    before = page.next_cursor || undefined;
  } while (before);
  expect(seen).toHaveLength(45);
  expect(new Set(seen).size).toBe(45);
  await expect(refundRequests(q.b.id, randomUUID())).rejects.toMatchObject({
    status: 400,
  });
});
it("delivers queued, held and retry email phases with current recipient/revision guards", async () => {
  const q = await queued();
  const es = await rows(
    pool,
    "select * from private.outbox where event_type='refund.requested' and resource_id=$1",
    [q.b.id],
  );
  expect(es).toHaveLength(1);
  const e = es[0];
  await waitForNotificationCapture(e.id, f.people.requester.id);
  expect(
    await refundRequestContext(pool, e, f.people.practitioner.id),
  ).toBeNull();
  expect(
    (await refundRequestContext(pool, e, f.people.requester.id))?.href,
  ).toBe(`/bookings/${q.b.id}`);
  await pool.query(
    "update private.refund_requests set failures=4 where id=$1",
    [q.r.id],
  );
  await dispatchRefunds(
    provider({
      createRefund: async () => {
        throw new Error("offline");
      },
    }),
  );
  const held = await one(
    pool,
    "select * from private.outbox where event_type='refund.request_held' and resource_id=$1",
    [q.b.id],
  );
  expect(
    await refundRequestContext(pool, held, f.people.requester.id),
  ).toBeNull();
  expect(
    await refundRequestContext(pool, held, f.people.admin.id),
  ).not.toBeNull();
  await waitForNotificationCapture(held.id, f.people.admin.id);
  await retryRefund(
    f.people.admin,
    q.r.id,
    "Provider connection reviewed; retry the exact original instruction.",
  );
  expect(await refundRequestContext(pool, held, f.people.admin.id)).toBeNull();
  expect(await refundRequestContext(pool, e, f.people.requester.id)).toBeNull();
  const retry = await one(
    pool,
    "select * from private.outbox where event_type='refund.retry_requested' and resource_id=$1",
    [q.b.id],
  );
  await waitForNotificationCapture(retry.id, f.people.admin.id);
}, 60000);
it("enforces MFA admin access on history, creation and retry with strict request inputs", async () => {
  const q = await queued();
  for (const who of ["", "requester", "practitioner", "password"]) {
    const code = who ? 403 : 401;
    expect(
      (await api(`/admin/bookings/${q.b.id}/refund-requests`, who)).status,
    ).toBe(code);
    expect(
      (
        await api(
          `/admin/bookings/${q.b.id}/refund-requests`,
          who,
          "POST",
          input(),
        )
      ).status,
    ).toBe(code);
    expect(
      (
        await api(`/admin/refund-requests/${q.r.id}/retry`, who, "POST", {
          reason: "Synthetic retry access check",
        })
      ).status,
    ).toBe(code);
  }
  expect((await api(`/admin/bookings/${q.b.id}/refund-requests`)).status).toBe(
    200,
  );
  expect(
    (
      await api(`/admin/bookings/${q.b.id}/refund-requests`, "admin", "POST", {
        ...input(),
        provider_refund_id: "re_injected",
      })
    ).status,
  ).toBe(400);
  const b = await paidRefundBooking(f),
    v = input();
  expect(
    (await api(`/admin/bookings/${b.b.id}/refund-requests`, "admin", "POST", v))
      .status,
  ).toBe(200);
  expect(
    (await api(`/admin/bookings/${b.b.id}/refund-requests`, "admin", "POST", v))
      .data.id,
  ).toBe(v.request_id);
  await pool.query(
    "update private.refund_requests set status='held' where id=$1",
    [v.request_id],
  );
  expect(
    (
      await api(
        `/admin/refund-requests/${v.request_id}/retry`,
        "admin",
        "POST",
        { reason: "Verified administrator retries the same instruction." },
      )
    ).status,
  ).toBe(200);
});
it("allows restricted runtime writes and denies public client access to private requests", async () => {
  const config = parse(fs.readFileSync(".env.local")),
    runtime = new pg.Pool({ connectionString: config.DATABASE_URL });
  try {
    expect(
      (await runtime.query("select count(*) from private.refund_requests"))
        .rows[0].count,
    ).toBeTruthy();
    await transaction(async (db) => {
      for (const role of ["anon", "authenticated"]) {
        await db.query("savepoint denied");
        await db.query(`set local role ${role}`);
        await expect(
          db.query("select * from private.refund_requests"),
        ).rejects.toMatchObject({ code: "42501" });
        await db.query("rollback to savepoint denied");
      }
    });
    const q = await queued();
    const c = await runtime.connect();
    try {
      await c.query("begin");
      await c.query(
        "update private.refund_requests set error='synthetic runtime permission check' where id=$1",
        [q.r.id],
      );
      await c.query("rollback");
    } finally {
      c.release();
    }
  } finally {
    await runtime.end();
  }
});
