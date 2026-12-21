import { beforeAll, afterAll, afterEach, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import Stripe from "stripe";
import fs from "node:fs";
import { parse } from "dotenv";
import pg from "pg";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import {
  enqueuePaymentCancellation,
  wakePaymentCancellation,
  claimCancellation,
  observeCancellation,
  dispatchCancellations,
  failCancellation,
  retryCancellation,
  cancellationContext,
  StripeCancellationProvider,
  type CancellationProvider,
  type CancelIntent,
} from "../apps/api/src/payments/payment-cancellations.ts";
import { schedule } from "../apps/api/src/scheduler.ts";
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
const snap = (id: string) =>
  one(pool, "select * from private.payment_cancellations where id=$1", [id]);
async function fixture({ mapped = true, queue = true, expired = true } = {}) {
  const q = await paidRefundBooking(f);
  await transaction(async (db) => {
    await db.query("delete from public.payments where booking_id=$1", [q.b.id]);
    await db.query(
      "update public.bookings set status=$2,payment_status='pending',identity_revealed_at=null,reserved_until=clock_timestamp()+($3*interval '1 minute') where id=$1",
      [q.b.id, queue ? "cancelled" : "awaiting_payment", expired ? -1 : 30],
    );
    await db.query("update public.jobs set status=$2 where id=$1", [
      q.j.id,
      queue ? "open" : "reserved",
    ]);
    await db.query(
      "update private.payment_attempts set status='requires_action',provider_account_id='acct_cancel_offline',provider_object_id=$2 where id=$1",
      [q.a.id, mapped ? q.a.provider_object_id : null],
    );
  });
  const r = queue
    ? await transaction((db) => enqueuePaymentCancellation(db, q.b.id))
    : null;
  return { ...q, r };
}
function intent(q: any, patch: Partial<CancelIntent> = {}): CancelIntent {
  return {
    id: q.a.provider_object_id,
    status: "requires_action",
    amount: q.a.amount,
    amount_received: 0,
    currency: "eur",
    livemode: false,
    metadata: { attempt_id: q.a.id, booking_id: q.b.id },
    ...patch,
  };
}
function provider(
  q: any,
  patch: Partial<CancellationProvider> = {},
): CancellationProvider {
  return {
    accountId: "acct_cancel_offline",
    verifyAccount: async () => {},
    retrieveIntent: async () => intent(q),
    cancelIntent: async () => intent(q, { status: "canceled" }),
    ...patch,
  };
}
async function event(
  q: any,
  p: CancelIntent,
  type = "payment_intent.canceled",
) {
  const stripe = new Stripe("sk_test_cancel_offline_signature"),
    id = `evt_cancel_${randomUUID().replaceAll("-", "")}`;
  f.events.push(id);
  const raw = JSON.stringify({
      id,
      type,
      object: "event",
      created: Math.floor(Date.now() / 1000),
      livemode: false,
      data: { object: { object: "payment_intent", ...p } },
    }),
    secret = process.env.STRIPE_WEBHOOK_SECRET!;
  await receiveProviderEvent(
    Buffer.from(raw),
    stripe.webhooks.generateTestHeaderString({ payload: raw, secret }),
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
beforeAll(() => waitForSharedIPBudget({ api: 75, auth: 6, mfa: 3 }), 65000);
beforeAll(async () => {
  f = await createRefundFixture();
}, 30000);
afterEach(async () => {
  vi.unstubAllEnvs();
  if (f)
    await pool.query(
      "update private.payment_cancellations set status='held',claim_token=null,lease_until=null,error='qa_fixture_idle' where booking_id=any($1::uuid[]) and status in('queued','dispatching')",
      [f.bookings],
    );
});
afterAll(async () => {
  if (f) await cleanupRefundFixture(f);
  await pool.end();
}, 30000);
it("keeps external cancellation dispatch disabled by default", async () => {
  vi.stubEnv("STRIPE_CANCELLATIONS_ENABLED", "false");
  const network = vi.spyOn(globalThis, "fetch");
  expect(await dispatchCancellations()).toBe(false);
  expect(network).not.toHaveBeenCalled();
  network.mockRestore();
});
it("uses the actual SDK with account proof, GET and stable original-intent cancel key", async () => {
  vi.stubEnv("STRIPE_CANCELLATIONS_ENABLED", "true");
  vi.stubEnv("PAYMENT_PROVIDER", "stripe_test");
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_offline");
  vi.stubEnv("STRIPE_ACCOUNT_ID", "acct_cancel_offline");
  const calls: any[] = [];
  const sdk = new StripeCancellationProvider(
    Stripe.createFetchHttpClient(async (url, init) => {
      calls.push({
        url: String(url),
        method: init?.method,
        headers: new Headers(init?.headers),
        body: new URLSearchParams(String(init?.body)),
      });
      return new Response(
        JSON.stringify(
          String(url).endsWith("/account")
            ? { id: "acct_cancel_offline" }
            : { id: "pi_sdk_offline", status: "canceled" },
        ),
        { headers: { "Content-Type": "application/json" } },
      );
    }),
  );
  await sdk.verifyAccount();
  await sdk.retrieveIntent("pi_sdk_offline");
  await sdk.cancelIntent("pi_sdk_offline", "same-command");
  await sdk.cancelIntent("pi_sdk_offline", "same-command");
  expect(calls[0].url).toBe("https://api.stripe.com/v1/account");
  expect(calls[1].method).toBe("GET");
  expect(calls[2].url).toBe(
    "https://api.stripe.com/v1/payment_intents/pi_sdk_offline/cancel",
  );
  expect(calls[2].body.get("cancellation_reason")).toBe("abandoned");
  expect(calls[2].headers.get("Idempotency-Key")).toBe(
    "pitchside:cancel:same-command",
  );
  expect(calls[3].headers.get("Idempotency-Key")).toBe(
    calls[2].headers.get("Idempotency-Key"),
  );
  expect(calls[2].headers.has("Stripe-Account")).toBe(false);
});
it("enqueues expiry atomically once while retaining a future reservation", async () => {
  const q = await fixture({ queue: false }),
    future = await fixture({ queue: false, expired: false });
  await schedule();
  await schedule();
  const rs = await rows(
    pool,
    "select * from private.payment_cancellations where booking_id=$1",
    [q.b.id],
  );
  expect(rs).toHaveLength(1);
  expect(rs[0].status).toBe("queued");
  expect(
    await one(
      pool,
      "select id from private.payment_cancellations where booking_id=$1",
      [future.b.id],
    ),
  ).toBeUndefined();
  expect(
    await one(
      pool,
      "select status,identity_revealed_at from public.bookings where id=$1",
      [q.b.id],
    ),
  ).toMatchObject({ status: "cancelled", identity_revealed_at: null });
  expect(
    await rows(
      pool,
      "select id from private.outbox where resource_id=$1 and event_type='payment.cancellation_queued'",
      [q.b.id],
    ),
  ).toHaveLength(1);
});
it("serializes concurrent workers and never creates money entries for a canceled intent", async () => {
  const q = await fixture(),
    cancel = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 30));
      return intent(q, { status: "canceled" });
    });
  await Promise.all([
    dispatchCancellations(provider(q, { cancelIntent: cancel })),
    dispatchCancellations(provider(q, { cancelIntent: cancel })),
  ]);
  expect(cancel).toHaveBeenCalledExactlyOnceWith(
    q.a.provider_object_id,
    q.r.id,
  );
  expect((await snap(q.r.id)).status).toBe("canceled");
  await event(q, intent(q, { status: "canceled" }));
  expect(
    await rows(pool, "select id from public.payments where booking_id=$1", [
      q.b.id,
    ]),
  ).toHaveLength(0);
  expect(
    await rows(
      pool,
      "select id from private.outbox where resource_id=$1 and event_type='payment.cancellation_confirmed'",
      [q.b.id],
    ),
  ).toHaveLength(1);
});
it("recovers a lost cancellation response by GET without another cancel", async () => {
  const q = await fixture();
  let canceled = false;
  const cancel = vi.fn(async () => {
    canceled = true;
    throw Error("Lost response");
  });
  const p = provider(q, {
    retrieveIntent: async () =>
      intent(q, { status: canceled ? "canceled" : "requires_action" }),
    cancelIntent: cancel,
  });
  await dispatchCancellations(p);
  await pool.query(
    "update private.payment_cancellations set next_attempt_at=now() where id=$1",
    [q.r.id],
  );
  await dispatchCancellations(p);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect((await snap(q.r.id)).status).toBe("canceled");
});
it("holds observed captures without inventing a ledger entry or canceling them", async () => {
  const q = await fixture(),
    cancel = vi.fn();
  await dispatchCancellations(
    provider(q, {
      retrieveIntent: async () =>
        intent(q, { status: "succeeded", amount_received: 17500 }),
      cancelIntent: cancel,
    }),
  );
  expect(cancel).not.toHaveBeenCalled();
  expect((await snap(q.r.id)).error).toBe("captured_payment_requires_review");
  expect(
    await rows(pool, "select id from public.payments where booking_id=$1", [
      q.b.id,
    ]),
  ).toHaveLength(0);
  expect(
    await one(
      pool,
      "select status,payment_status,payout_status,identity_revealed_at from public.bookings where id=$1",
      [q.b.id],
    ),
  ).toMatchObject({
    status: "cancelled",
    payment_status: "review_required",
    payout_status: "paused",
    identity_revealed_at: null,
  });
});
it("lets a signed capture win a cancel race while keeping the expired booking locked", async () => {
  const q = await fixture();
  const cancel = vi.fn(async () => {
    await event(
      q,
      intent(q, { status: "succeeded", amount_received: 17500 }),
      "payment_intent.succeeded",
    );
    throw Error("Already succeeded");
  });
  await dispatchCancellations(provider(q, { cancelIntent: cancel }));
  await pool.query(
    "update private.payment_cancellations set next_attempt_at=now() where id=$1",
    [q.r.id],
  );
  await dispatchCancellations(provider(q, { cancelIntent: cancel }));
  expect(cancel).toHaveBeenCalledTimes(1);
  expect((await snap(q.r.id)).status).toBe("held");
  expect(
    await rows(pool, "select id from public.payments where booking_id=$1", [
      q.b.id,
    ]),
  ).toHaveLength(1);
  expect(
    await one(
      pool,
      "select status,payment_status,identity_revealed_at from public.bookings where id=$1",
      [q.b.id],
    ),
  ).toMatchObject({
    status: "cancelled",
    payment_status: "review_required",
    identity_revealed_at: null,
  });
});
it("invalidates a queued cancellation-confirmation email when a signed capture supersedes it", async () => {
  const q = await fixture();
  await dispatchCancellations(provider(q));
  const e = await one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='payment.cancellation_confirmed'",
    [q.b.id],
  );
  expect(
    await cancellationContext(pool, e, f.people.requester.id),
  ).not.toBeNull();
  await event(
    q,
    intent(q, { status: "succeeded", amount_received: 17500 }),
    "payment_intent.succeeded",
  );
  expect((await snap(q.r.id)).error).toBe("captured_payment_requires_review");
  expect(await cancellationContext(pool, e, f.people.requester.id)).toBeNull();
});
it("rejects mismatched amount, metadata and live objects before cancel", async () => {
  for (const patch of [
    { amount: 1 },
    { metadata: { attempt_id: randomUUID(), booking_id: randomUUID() } },
    { livemode: true },
  ]) {
    const q = await fixture(),
      cancel = vi.fn();
    await dispatchCancellations(
      provider(q, {
        retrieveIntent: async () => intent(q, patch),
        cancelIntent: cancel,
      }),
    );
    expect(cancel).not.toHaveBeenCalled();
    expect((await snap(q.r.id)).error).toBe("unexpected_provider_intent");
  }
});
it("holds a missing mapping and verifies the original candidate before canceling", async () => {
  const q = await fixture({ mapped: false }),
    cancel = vi.fn(async () => intent(q, { status: "canceled" }));
  await dispatchCancellations(provider(q, { cancelIntent: cancel }));
  expect((await snap(q.r.id)).error).toBe("provider_mapping_missing");
  expect(cancel).not.toHaveBeenCalled();
  await expect(
    retryCancellation(
      f.people.admin,
      q.r.id,
      1,
      "Locate the original intent first.",
    ),
  ).rejects.toMatchObject({ status: 409 });
  await retryCancellation(
    f.people.admin,
    q.r.id,
    1,
    "Original provider object located from account history.",
    q.a.provider_object_id,
  );
  expect(
    (
      await one(
        pool,
        "select provider_object_id from private.payment_attempts where id=$1",
        [q.a.id],
      )
    ).provider_object_id,
  ).toBeNull();
  await dispatchCancellations(provider(q, { cancelIntent: cancel }));
  expect(cancel).toHaveBeenCalledTimes(1);
  expect((await snap(q.r.id)).status).toBe("canceled");
  expect(
    (
      await one(
        pool,
        "select provider_object_id from private.payment_attempts where id=$1",
        [q.a.id],
      )
    ).provider_object_id,
  ).toBe(q.a.provider_object_id);
});
it("does not promote an unrelated candidate or permit stale retry revisions", async () => {
  const q = await fixture({ mapped: false });
  await dispatchCancellations(provider(q));
  await retryCancellation(
    f.people.admin,
    q.r.id,
    1,
    "Read-only candidate proof must match the original attempt.",
    "pi_other",
  );
  const cancel = vi.fn();
  await dispatchCancellations(
    provider(q, {
      retrieveIntent: async () =>
        intent(q, {
          id: "pi_other",
          metadata: { attempt_id: randomUUID(), booking_id: q.b.id },
        }),
      cancelIntent: cancel,
    }),
  );
  expect(cancel).not.toHaveBeenCalled();
  expect(
    (
      await one(
        pool,
        "select provider_object_id from private.payment_attempts where id=$1",
        [q.a.id],
      )
    ).provider_object_id,
  ).toBeNull();
  await expect(
    retryCancellation(
      f.people.admin,
      q.r.id,
      1,
      "Stale retry cannot authorize a new revision.",
      "pi_other",
    ),
  ).rejects.toMatchObject({ status: 409 });
});
it("wakes only missing-mapping holds when a late create response is retained", async () => {
  const q = await fixture({ mapped: false });
  await dispatchCancellations(provider(q));
  await transaction(async (db) => {
    await db.query("select id from public.bookings where id=$1 for update", [
      q.b.id,
    ]);
    await db.query(
      "update private.payment_attempts set provider_object_id=$2 where id=$1",
      [q.a.id, q.a.provider_object_id],
    );
    await wakePaymentCancellation(db, q.a.id);
  });
  expect(await snap(q.r.id)).toMatchObject({
    status: "queued",
    revision: 2,
    error: null,
  });
  await dispatchCancellations(provider(q));
  expect((await snap(q.r.id)).status).toBe("canceled");
});
it("holds changed account binding without any provider request", async () => {
  const q = await fixture(),
    get = vi.fn(),
    cancel = vi.fn();
  await dispatchCancellations(
    provider(q, {
      accountId: "acct_wrong",
      retrieveIntent: get,
      cancelIntent: cancel,
    }),
  );
  expect(get).not.toHaveBeenCalled();
  expect(cancel).not.toHaveBeenCalled();
  expect((await snap(q.r.id)).error).toBe("provider_account_changed");
});
it("bounds failures, sanitizes errors and rechecks the retry authorizer", async () => {
  const q = await fixture(),
    p = provider(q, {
      verifyAccount: async () => {
        throw Error("sk_test_do_not_store");
      },
    });
  for (let n = 0; n < 5; n++) {
    await pool.query(
      "update private.payment_cancellations set next_attempt_at=now() where id=$1",
      [q.r.id],
    );
    await dispatchCancellations(p);
  }
  expect(await snap(q.r.id)).toMatchObject({
    status: "held",
    failures: 5,
    error: "provider_response_uncertain",
  });
  await retryCancellation(
    f.people.admin,
    q.r.id,
    1,
    "Verified current administrator reauthorizes cancellation.",
  );
  try {
    await pool.query("update public.profiles set is_admin=false where id=$1", [
      f.people.admin.id,
    ]);
    const get = vi.fn();
    await dispatchCancellations(provider(q, { retrieveIntent: get }));
    expect(get).not.toHaveBeenCalled();
    expect((await snap(q.r.id)).error).toBe(
      "authorizing_admin_no_longer_active",
    );
  } finally {
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      f.people.admin.id,
    ]);
  }
});
it("fences stale workers and rechecks booking state after the provider GET", async () => {
  const q = await fixture(),
    old = await transaction((db) =>
      claimCancellation(db, "acct_cancel_offline"),
    );
  await pool.query(
    "update private.payment_cancellations set lease_until=now()-interval '1 second' where id=$1",
    [q.r.id],
  );
  const next = await transaction((db) =>
    claimCancellation(db, "acct_cancel_offline"),
  );
  expect(next.claim_token).not.toBe(old.claim_token);
  expect(
    await observeCancellation(old, intent(q, { status: "canceled" })),
  ).toBe(false);
  await failCancellation(old);
  expect((await snap(q.r.id)).failures).toBe(0);
  await pool.query(
    "update public.bookings set status='awaiting_payment',reserved_until=now()+interval '30 minutes' where id=$1",
    [q.b.id],
  );
  expect(await observeCancellation(next, intent(q))).toBe(false);
  expect((await snap(q.r.id)).error).toBe("reservation_context_changed");
});
it("rolls back a terminal update if its lease expires while writing audit", async () => {
  const q = await fixture(),
    r = await transaction((db) => claimCancellation(db, "acct_cancel_offline")),
    locker = await pool.connect();
  await locker.query("begin");
  await locker.query("lock table private.audit in share mode");
  await pool.query(
    "update private.payment_cancellations set lease_until=clock_timestamp()+interval '180 milliseconds' where id=$1",
    [r.id],
  );
  const timer = setTimeout(() => void locker.query("commit"), 350);
  try {
    await expect(
      observeCancellation(r, intent(q, { status: "canceled" })),
    ).rejects.toMatchObject({ status: 409 });
  } finally {
    clearTimeout(timer);
    await locker.query("rollback");
    locker.release();
  }
  expect((await snap(r.id)).status).toBe("dispatching");
  expect(
    (
      await one(
        pool,
        "select status from private.payment_attempts where id=$1",
        [q.a.id],
      )
    ).status,
  ).toBe("requires_action");
});
it("delivers distinct queued, held and confirmed phases with current recipient and revision guards", async () => {
  const q = await fixture({ mapped: false });
  async function check(type: string, user: string) {
    const e = await one(
      pool,
      "select * from private.outbox where resource_id=$1 and event_type=$2 order by created_at desc limit 1",
      [q.b.id, type],
    );
    // The embedded worker can own the delivery while this test's batches find
    // nothing to claim. Wait for committed acceptance and the exact capture
    // before advancing the cancellation revision to its next phase.
    await waitForNotificationCapture(e.id, f.people[user].id);
    return e;
  }
  const queued = await check("payment.cancellation_queued", "admin");
  expect(
    await cancellationContext(pool, queued, f.people.requester.id),
  ).toBeNull();
  await dispatchCancellations(provider(q));
  const held = await check("payment.cancellation_held", "admin");
  expect(await cancellationContext(pool, queued, f.people.admin.id)).toBeNull();
  await retryCancellation(
    f.people.admin,
    q.r.id,
    1,
    "Original intent found; verify before canceling.",
    q.a.provider_object_id,
  );
  expect(await cancellationContext(pool, held, f.people.admin.id)).toBeNull();
  await check("payment.cancellation_queued", "admin");
  await dispatchCancellations(provider(q));
  const confirmed = await check("payment.cancellation_confirmed", "requester");
  expect(
    (await cancellationContext(pool, confirmed, f.people.requester.id))?.href,
  ).toBe(`/bookings/${q.b.id}`);
  expect(
    await cancellationContext(pool, confirmed, f.people.practitioner.id),
  ).toBeNull();
});
it("enforces MFA roles, strict retry inputs, stale revisions and the actionable admin filter", async () => {
  const q = await fixture();
  for (const who of ["", "requester", "practitioner", "password"]) {
    expect(
      (await api(`/admin/bookings/${q.b.id}/payment-cancellation`, who)).status,
    ).toBe(who ? 403 : 401);
    expect(
      (
        await api(`/admin/payment-cancellations/${q.r.id}/retry`, who, "POST", {
          revision: 1,
          reason: "Synthetic role denial check.",
        })
      ).status,
    ).toBe(who ? 403 : 401);
  }
  expect(
    (await api(`/admin/bookings/${q.b.id}/payment-cancellation`)).data.request
      .id,
  ).toBe(q.r.id);
  const page = await api("/admin/queues/payments?filter=cancellation");
  expect(page.status).toBe(200);
  expect(JSON.stringify(page.data)).toContain(q.b.id);
  await pool.query(
    "update private.payment_cancellations set status='held' where id=$1",
    [q.r.id],
  );
  expect(
    (
      await api(
        `/admin/payment-cancellations/${q.r.id}/retry`,
        "admin",
        "POST",
        { revision: 1, reason: "Synthetic extra input check.", amount: 1 },
      )
    ).status,
  ).toBe(400);
  expect(
    (
      await api(
        `/admin/payment-cancellations/${q.r.id}/retry`,
        "admin",
        "POST",
        {
          revision: 1,
          reason: "Current MFA administrator requests exact retry.",
        },
      )
    ).status,
  ).toBe(200);
  expect(
    (
      await api(
        `/admin/payment-cancellations/${q.r.id}/retry`,
        "admin",
        "POST",
        {
          revision: 1,
          reason: "Stale duplicate cannot authorize another revision.",
        },
      )
    ).status,
  ).toBe(409);
});
it("permits restricted worker writes and denies direct private-table client access", async () => {
  const runtime = new pg.Pool({
    connectionString: parse(fs.readFileSync(".env.local")).DATABASE_URL,
  });
  try {
    const q = await fixture();
    const c = await runtime.connect();
    try {
      await c.query("begin");
      await c.query(
        "update private.payment_cancellations set error='runtime permission check' where id=$1",
        [q.r.id],
      );
      await c.query("rollback");
    } finally {
      c.release();
    }
    await transaction(async (db) => {
      for (const role of ["anon", "authenticated"]) {
        await db.query("savepoint denied");
        await db.query(`set local role ${role}`);
        await expect(
          db.query("select * from private.payment_cancellations"),
        ).rejects.toMatchObject({ code: "42501" });
        await db.query("rollback to savepoint denied");
      }
    });
  } finally {
    await runtime.end();
  }
});
