import { refundRequests } from "../apps/api/src/payments/refund-requests.ts";
import { beforeAll, beforeEach, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import Stripe from "stripe";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import {
  authorizeTransfer,
  claimTransfer,
  dispatchTransfer,
  recoverTransfer,
} from "../apps/api/src/payments/practitioner-transfers.ts";
import {
  receiveProviderEvent,
  projectProviderEvent,
  storeProviderEvent,
} from "../apps/api/src/payments/stripe-webhook.ts";
import { processProviderEvents } from "../apps/api/src/payments/provider-events.ts";
import {
  claimRecovery,
  commitRecoveryPage,
} from "../apps/api/src/payments/provider-recovery.ts";
import { buildAccountExport } from "../apps/api/src/account-export.ts";
import { readAdminQueue } from "../apps/api/src/admin-queues.ts";
import { canReceive } from "../apps/api/src/events.ts";
import { notificationVisibility } from "../apps/api/src/operations-alerts.ts";
import {
  createRefundFixture,
  paidRefundBooking,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
let f: RefundFixture, b: any, a: any, c: any, t: any;
const refs: string[] = [],
  runs: string[] = [],
  runtime = runtimePool(),
  platform = "acct_reversal_platform",
  secret = "whsec_local_reversals";
const signer = new Stripe("sk_test_local_signature_only");
const actor = () => ({
  ...f.people.admin,
  mfa_verified: true,
  auth_session_id: JSON.parse(
    Buffer.from(f.people.admin.token.split(".")[1], "base64url").toString(),
  ).session_id,
});
const read = () =>
  one(pool, "select * from private.practitioner_transfers where id=$1", [t.id]);
function object(total = 0, patch: any = {}) {
  return {
    id: "tr_" + t.id.replaceAll("-", ""),
    object: "transfer",
    livemode: false,
    amount: 16000,
    amount_reversed: total,
    reversed: total === 16000,
    currency: "eur",
    destination: c.account_id,
    source_transaction: "ch_" + a.id.replaceAll("-", ""),
    transfer_group: `booking_${b.id}`,
    metadata: { pitchside_transfer_id: t.id, booking_id: b.id },
    ...patch,
  };
}
function event(total = 0, patch: any = {}, type = "transfer.reversed") {
  return {
    id: "evt_reversal_" + randomUUID().replaceAll("-", ""),
    type,
    created: Math.floor(Date.now() / 1000),
    livemode: false,
    data: { object: object(total, patch) },
  };
}
function provider() {
  return {
    platformId: platform,
    verifyPlatform: async () => {},
    retrieveAccount: async () => ({
      id: c.account_id,
      object: "account",
      type: "express",
      country: "IE",
      metadata: { pitchside_connect_id: c.id },
      details_submitted: true,
      payouts_enabled: true,
      capabilities: { transfers: "active" },
      requirements: {
        currently_due: [],
        past_due: [],
        pending_verification: [],
        disabled_reason: null,
      },
    }),
    retrieveIntent: async () => ({
      id: a.provider_object_id,
      object: "payment_intent",
      livemode: false,
      status: "succeeded",
      amount: 17500,
      amount_received: 17500,
      currency: "eur",
      metadata: { attempt_id: a.id, booking_id: b.id },
      latest_charge: "ch_" + a.id.replaceAll("-", ""),
    }),
    retrieveCharge: async () => ({
      id: "ch_" + a.id.replaceAll("-", ""),
      object: "charge",
      livemode: false,
      payment_intent: a.provider_object_id,
      paid: true,
      captured: true,
      disputed: false,
      refunded: false,
      amount: 17500,
      amount_captured: 17500,
      amount_refunded: 0,
      currency: "eur",
      payment_method_details: { type: "card" },
      transfer_group: `booking_${b.id}`,
    }),
    createTransfer: async () => object(),
    retrieveTransfer: async () => object(),
  };
}
async function send(e: any, account = platform) {
  f.events.push(e.id);
  const raw = JSON.stringify(e);
  return receiveProviderEvent(
    Buffer.from(raw),
    signer.webhooks.generateTestHeaderString({ payload: raw, secret }),
    secret,
    account,
  );
}
async function drainEvent(e: any, status = "processed") {
  await processProviderEvents();
  await expect
    .poll(
      async () =>
        (
          await one(
            pool,
            "select status from private.provider_events where id=$1",
            [e.id],
          )
        )?.status,
      { timeout: 5000 },
    )
    .toBe(status);
}
async function accepted(lost = false) {
  const p = provider();
  if (lost)
    p.createTransfer = async () => {
      throw Error("response lost");
    };
  await dispatchTransfer(await claimTransfer(platform, t.id), p);
}
async function api(path: string, u: any) {
  const r = await fetch("http://127.0.0.1:4100/api/v1" + path, {
    headers: { Authorization: `Bearer ${u.token}` },
  });
  expect(r.status).toBe(200);
  return r.json();
}
beforeAll(async () => {
  f = await createRefundFixture();
});
beforeEach(async () => {
  const x = await paidRefundBooking(f);
  b = x.b;
  a = x.a;
  await pool.query(
    "update public.bookings set status='completed',payout_status='pending',starts_at=now()-$2*interval '1 day'-interval '4 hours',ends_at=now()-$2*interval '1 day'-interval '1 hour' where id=$1",
    [b.id, f.slot],
  );
  await pool.query(
    "update private.payment_attempts set provider_account_id=$2 where id=$1",
    [a.id, platform],
  );
  c = await one(
    pool,
    "insert into private.connect_accounts(user_id,platform_id,account_id,create_started_at,state,details_submitted,payouts_enabled,transfers_active,checked_at,synced_generation) values($1,$2,'acct_reversal_practitioner',now(),'ready',true,true,true,now(),1) on conflict(user_id) do update set checked_at=now() returning *",
    [f.people.practitioner.id, platform],
  );
  const id = randomUUID();
  refs.push(id);
  t = await authorizeTransfer(b.id, actor(), {
    request_id: id,
    acknowledge: true,
  });
});
afterAll(async () => {
  if (f) {
    await pool.query(
      "delete from private.transfer_adjustments where transfer_id=any($1::uuid[])",
      [refs],
    );
    await pool.query(
      "delete from private.practitioner_transfers where id=any($1::uuid[])",
      [refs],
    );
    await pool.query("delete from private.connect_accounts where user_id=$1", [
      f.people.practitioner.id,
    ]);
    await pool.query(
      "delete from private.provider_recovery_events where run_id=any($1::uuid[])",
      [runs],
    );
    await pool.query(
      "delete from private.provider_recovery_runs where id=any($1::uuid[])",
      [runs],
    );
    await cleanupRefundFixture(f, { resources: refs });
  }
  await runtime.end();
  await pool.end();
}, 30000);
it("requires valid fresh platform sandbox signatures and consistent reversal totals", async () => {
  await accepted();
  const e = event(1000),
    raw = JSON.stringify(e);
  await expect(
    receiveProviderEvent(Buffer.from(raw), "bad", secret, platform),
  ).rejects.toMatchObject({ status: 400 });
  await expect(
    receiveProviderEvent(
      Buffer.from(raw),
      signer.webhooks.generateTestHeaderString({
        payload: raw,
        secret,
        timestamp: Math.floor(Date.now() / 1000) - 600,
      }),
      secret,
      platform,
    ),
  ).rejects.toMatchObject({ status: 400 });
  await expect(
    send({
      ...e,
      id: "evt_" + randomUUID().replaceAll("-", ""),
      livemode: true,
    }),
  ).rejects.toMatchObject({ status: 400 });
  await expect(
    send({
      ...e,
      id: "evt_" + randomUUID().replaceAll("-", ""),
      account: c.account_id,
    }),
  ).rejects.toMatchObject({ status: 400 });
  await expect(send(event(16001))).rejects.toBeTruthy();
  await expect(send(event(1000, { reversed: true }))).rejects.toBeTruthy();
  expect((await read()).amount_reversed).toBe(0);
});
it("recovers an accepted transfer from a signed creation callback after a lost response", async () => {
  await accepted(true);
  expect((await read()).status).toBe("queued");
  const e = event(0, {}, "transfer.created");
  await send(e);
  await drainEvent(e);
  expect(await read()).toMatchObject({
    status: "submitted",
    amount_reversed: 0,
    provider_transfer_id: object().id,
  });
  expect(await claimTransfer(platform, t.id)).toBeNull();
});
it("fences an in-flight POST response after a callback already records acceptance", async () => {
  const p = provider();
  p.createTransfer = async () => {
    const e = event(0, {}, "transfer.created");
    await send(e);
    await drainEvent(e);
    return object();
  };
  expect(await dispatchTransfer(await claimTransfer(platform, t.id), p)).toBe(
    false,
  );
  expect((await read()).status).toBe("submitted");
  expect(
    await rows(
      pool,
      "select id from private.outbox where resource_id=$1 and event_type='transfer.submitted'",
      [t.id],
    ),
  ).toHaveLength(1);
});
it("records only cumulative increases and preserves reversal truth across duplicates and out-of-order callbacks", async () => {
  await accepted();
  for (const n of [3000, 0, 16000, 3000, 16000]) {
    const e = event(n, {}, n ? "transfer.reversed" : "transfer.created");
    await send(e);
    await send(e);
    await drainEvent(e);
  }
  expect((await read()).amount_reversed).toBe(16000);
  expect(
    await one(
      pool,
      "select payout_status,payment_status from public.bookings where id=$1",
      [b.id],
    ),
  ).toEqual({ payout_status: "paused", payment_status: "paid" });
  expect(
    (
      await rows(
        pool,
        "select amount from private.transfer_adjustments where transfer_id=$1 order by cumulative_amount",
        [t.id],
      )
    ).map((x) => x.amount),
  ).toEqual([3000, 13000]);
  expect(
    await rows(
      pool,
      "select id from public.payments where booking_id=$1 and kind in('payout','refund')",
      [b.id],
    ),
  ).toEqual([]);
});
it("quarantines mismatched source, destination, booking, platform, amount and provider reference", async () => {
  await accepted();
  for (const patch of [
    { source_transaction: "ch_wrong" },
    { destination: "acct_wrong" },
    { metadata: { pitchside_transfer_id: t.id, booking_id: randomUUID() } },
    { amount: 17000 },
    { id: "tr_wrong" },
  ]) {
    const e = event(1000, patch);
    await send(e);
    await drainEvent(e, "review");
  }
  const e = event(1000);
  await send(e, "acct_wrong_platform");
  await drainEvent(e, "review");
  expect((await read()).amount_reversed).toBe(0);
});
it("rejects conflicting replay identities, preserves platform binding and ignores unrelated transfers without retaining arbitrary metadata", async () => {
  await accepted();
  const e = event(1000, {
    metadata: {
      pitchside_transfer_id: t.id,
      booking_id: b.id,
      private: "PRIVATE_CALLBACK_PII",
    },
    description: "PRIVATE_CALLBACK_PII",
    destination_payment: "py_private",
  });
  await send(e);
  await expect(
    send({ ...e, data: { object: object(2000) } }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(send(e, "acct_other")).rejects.toMatchObject({ status: 409 });
  const stored = await one(
    pool,
    "select * from private.provider_events where id=$1",
    [e.id],
  );
  expect(JSON.stringify(stored)).not.toContain("PRIVATE_CALLBACK_PII");
  expect(JSON.stringify(stored)).not.toContain("py_private");
  const unrelated = event(0, {
    metadata: {},
    source_transaction: null,
    currency: "usd",
  });
  await send(unrelated);
  expect(
    (
      await one(
        pool,
        "select status from private.provider_events where id=$1",
        [unrelated.id],
      )
    ).status,
  ).toBe("ignored");
});
it("keeps reversal ledger, booking state and notifications atomic after persistence failure", async () => {
  await accepted();
  await pool.query(
    "alter table private.outbox add constraint test_reversal_atomic check(event_type<>'payout.reversed') not valid",
  );
  const e = event(5000);
  try {
    await send(e);
    await processProviderEvents();
    expect((await read()).amount_reversed).toBe(0);
    expect(
      await rows(
        pool,
        "select id from private.transfer_adjustments where transfer_id=$1",
        [t.id],
      ),
    ).toEqual([]);
  } finally {
    await pool.query(
      "alter table private.outbox drop constraint test_reversal_atomic",
    );
  }
  await pool.query(
    "update private.provider_events set next_attempt_at=now() where id=$1",
    [e.id],
  );
  await drainEvent(e);
  expect((await read()).amount_reversed).toBe(5000);
});
it("refuses financial settlement for an instruction never submitted or locally cancelled", async () => {
  let e = event(16000);
  await send(e);
  await drainEvent(e, "review");
  await recoverTransfer(t.id, actor(), {
    action: "cancel",
    expected_revision: t.revision,
  });
  e = event(0, {}, "transfer.created");
  await send(e);
  await drainEvent(e, "review");
  expect((await read()).status).toBe("cancelled");
});
it("reconciles a previously uncertain transfer that has already been partly reversed", async () => {
  await accepted(true);
  await pool.query(
    "update private.practitioner_transfers set attempts=6,next_attempt_at=now() where id=$1",
    [t.id],
  );
  await claimTransfer(platform, t.id);
  const p = provider();
  p.retrieveTransfer = async () => object(4000);
  await recoverTransfer(
    t.id,
    actor(),
    {
      action: "reconcile",
      expected_revision: (await read()).revision,
      candidate_id: object().id,
    },
    p,
  );
  expect(await read()).toMatchObject({
    status: "submitted",
    amount_reversed: 4000,
  });
  expect(
    await one(
      pool,
      "select recorded_by,event_id from private.transfer_adjustments where transfer_id=$1",
      [t.id],
    ),
  ).toEqual({ recorded_by: actor().id, event_id: null });
});
it("enforces private immutable adjustments and gives only own financial summaries/exports", async () => {
  await accepted();
  const e = event(2000);
  await send(e);
  await drainEvent(e);
  await expect(
    runtime.query(
      "update private.practitioner_transfers set amount_reversed=0 where id=$1",
      [t.id],
    ),
  ).rejects.toMatchObject({ code: "23514" });
  await expect(
    runtime.query(
      "update private.provider_events set platform_id='acct_other' where id=$1",
      [e.id],
    ),
  ).rejects.toMatchObject({ code: "23514" });
  await expect(
    runtime.query(
      "update private.transfer_adjustments set cumulative_amount=5 where transfer_id=$1",
      [t.id],
    ),
  ).rejects.toMatchObject({ code: "42501" });
  const own = JSON.parse(
    (await buildAccountExport(runtime, f.people.practitioner.id)).payload,
  );
  expect(
    own.sections.transfer_adjustments.some(
      (r: any) => r.transfer_id === t.id && r.amount === 2000,
    ),
  ).toBe(true);
  expect(JSON.stringify(own.sections.transfer_adjustments)).not.toMatch(
    /acct_|tr_|evt_|recorded_by":/,
  );
  const other = JSON.parse(
    (await buildAccountExport(runtime, f.people.requester.id)).payload,
  );
  expect(other.sections.transfer_adjustments).toEqual([]);
  expect(
    (await api(`/bookings/${b.id}`, f.people.practitioner)).transfer
      .amount_reversed,
  ).toBe(2000);
  expect(
    (await api(`/bookings/${b.id}`, f.people.requester)).transfer,
  ).toBeUndefined();
  expect(
    (await api("/earnings", f.people.practitioner)).find(
      (x: any) => x.id === b.id,
    ).transfer.amount_reversed,
  ).toBe(2000);
  const queue = await readAdminQueue("transfers", {
    filter: "reversed",
    q: b.id,
  });
  expect(queue.items[0].amount_reversed).toBe(2000);
});
it("sends exact local reversal email and invalidates stale notices across email, push, inbox and Supabase", async () => {
  await accepted();
  const e = event(3000);
  await send(e);
  await drainEvent(e);
  const notice = await one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='payout.reversed'",
    [t.id],
  );
  expect(notice.recipient_ids).toContain(actor().id);
  expect(notice.recipient_ids).not.toContain(f.people.requester.id);
  const capture = await waitForNotificationCapture(
    notice.id,
    f.people.practitioner.id,
  );
  await waitForNotificationCapture(notice.id, actor().id);
  expect(capture.delivery.body).toContain("connected-account transfer");
  expect(capture.delivery.body).not.toMatch(/acct_|tr_|ch_|PRIVATE/);
  const d = {
    ...capture.delivery,
    event_id: notice.id,
    user_id: f.people.practitioner.id,
    email: f.people.practitioner.email,
  };
  expect(await canReceive(pool, d, "push")).toBe(true);
  const direct = async () => {
    const r = await fetch(
      `${process.env.SUPABASE_URL}/rest/v1/notifications?id=eq.${capture.delivery.notification_id}&select=id`,
      {
        headers: {
          apikey: process.env.SUPABASE_ANON_KEY!,
          Authorization: `Bearer ${f.people.practitioner.token}`,
        },
      },
    );
    expect(r.status).toBe(200);
    return r.json();
  };
  expect(await direct()).toHaveLength(1);
  const full = event(16000);
  await send(full);
  await drainEvent(full);
  expect(await canReceive(pool, d, "email")).toBe(false);
  expect(await canReceive(pool, d, "push")).toBe(false);
  expect(await direct()).toEqual([]);
  expect(
    await one(
      pool,
      `select n.id from public.notifications n where n.event_id=$1 and ${notificationVisibility}`,
      [notice.id],
    ),
  ).toBeUndefined();
});
it("replays a historical ignored transfer receipt into the new signed projection", async () => {
  await accepted();
  const e = event(500),
    p = projectProviderEvent(e as any);
  f.events.push(e.id);
  await pool.query(
    "insert into private.provider_events(id,event_type,object_id,event_created,fingerprint,payload,status,projection_version) values($1,$2,$3,$4,$5,'{}','ignored',2)",
    [e.id, e.type, e.data.object.id, e.created, p.legacyFingerprint],
  );
  await send(e);
  await drainEvent(e);
  expect(
    await one(
      pool,
      "select projection_version,platform_id from private.provider_events where id=$1",
      [e.id],
    ),
  ).toEqual({ projection_version: 3, platform_id: platform });
  expect((await read()).amount_reversed).toBe(500);
});
it("commits recovered transfer events with the recovery platform and cursor in one transaction", async () => {
  await accepted();
  const e = event(700),
    now = Math.floor(Date.now() / 1000);
  e.created = now - 300;
  f.events.push(e.id);
  const run = await one(
    pool,
    "insert into private.provider_recovery_runs(account_id,window_start,window_end) values($1,$2,$3) returning *",
    [platform, now - 600, now - 120],
  );
  runs.push(run.id);
  await transaction(async (db) => {
    const claim = await claimRecovery(db, platform);
    expect(claim.id).toBe(run.id);
    await commitRecoveryPage(db, claim, { data: [e] as any, has_more: false });
  });
  await drainEvent(e);
  const saved = await one(
    pool,
    "select platform_id,first_source,api_recovered_at from private.provider_events where id=$1",
    [e.id],
  );
  expect(saved).toMatchObject({
    platform_id: platform,
    first_source: "provider_api",
    api_recovered_at: expect.any(Date),
  });
  expect((await read()).amount_reversed).toBe(700);
});

it("reserves refunds until the entire provider transfer is reversed, without permitting a new transfer", async () => {
  await accepted();
  const partial = event(3000);
  await send(partial);
  await drainEvent(partial);
  expect((await refundRequests(b.id)).can_request).toBe(false);
  const full = event(16000);
  await send(full);
  await drainEvent(full);
  expect((await refundRequests(b.id)).can_request).toBe(true);
  const again = await authorizeTransfer(b.id, actor(), {
    request_id: randomUUID(),
    acknowledge: true,
  });
  expect(again.id).toBe(t.id);
  expect(await claimTransfer(platform, t.id)).toBeNull();
});
it("serializes concurrent identical reversal totals into one immutable adjustment", async () => {
  await accepted();
  const events = [event(9000), event(9000)];
  await Promise.all(events.map((e) => send(e)));
  await Promise.all(events.map((e) => drainEvent(e)));
  expect((await read()).amount_reversed).toBe(9000);
  expect(
    await rows(
      pool,
      "select amount from private.transfer_adjustments where transfer_id=$1",
      [t.id],
    ),
  ).toEqual([{ amount: 9000 }]);
});
