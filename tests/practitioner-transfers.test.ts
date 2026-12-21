import {
  enrollFinanceRequester,
  setRequesterFinance,
  removeRequesterStaffFixture,
  assertFinanceNoticeAccess,
} from "./helpers/delegated-finance-fixture.ts";
import {
  beforeAll,
  beforeEach,
  afterEach,
  afterAll,
  it,
  expect,
  vi,
} from "vitest";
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
  StripeTransferProvider,
  verifyTransferSource,
  type TransferProvider,
} from "../apps/api/src/payments/transfer-provider.ts";
import {
  refundRequests,
  requestRefund,
} from "../apps/api/src/payments/refund-requests.ts";
import { readAdminQueue } from "../apps/api/src/admin-queues.ts";
import { buildAccountExport } from "../apps/api/src/account-export.ts";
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
let f: RefundFixture, b: any, a: any, c: any;
const refs: string[] = [],
  platform = "acct_transfer_platform",
  runtime = runtimePool();
const actor = () => ({
  ...f.people.admin,
  mfa_verified: true,
  auth_session_id: JSON.parse(
    Buffer.from(f.people.admin.token.split(".")[1], "base64url").toString(),
  ).session_id,
});
const read = (id: string) =>
  one(pool, "select * from private.practitioner_transfers where id=$1", [id]);
class Provider implements TransferProvider {
  platformId = platform;
  calls: any[] = [];
  results = new Map<string, any>();
  async verifyPlatform() {}
  async retrieveAccount(id: string) {
    return {
      id,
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
    };
  }
  async retrieveIntent(id: string) {
    return {
      id,
      object: "payment_intent",
      livemode: false,
      status: "succeeded",
      amount: 17500,
      amount_received: 17500,
      currency: "eur",
      metadata: { attempt_id: a.id, booking_id: b.id },
      latest_charge: "ch_" + a.id.replaceAll("-", ""),
    };
  }
  async retrieveCharge(id: string) {
    return {
      id,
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
      billing_details: { email: "PRIVATE_CHARGE_PII" },
    };
  }
  async createTransfer(t: any) {
    this.calls.push(t);
    const x = {
      id: "tr_" + t.id.replaceAll("-", ""),
      object: "transfer",
      livemode: false,
      amount: t.amount,
      currency: t.currency,
      destination: t.destination_id,
      source_transaction: t.source_charge,
      transfer_group: `booking_${t.booking_id}`,
      metadata: { pitchside_transfer_id: t.id, booking_id: t.booking_id },
      amount_reversed: 0,
      reversed: false,
    };
    this.results.set(x.id, x);
    return x;
  }
  async retrieveTransfer(id: string) {
    return this.results.get(id);
  }
}
async function authorize() {
  const id = randomUUID();
  refs.push(id);
  return authorizeTransfer(b.id, actor(), {
    request_id: id,
    acknowledge: true,
  });
}
async function api(path: string, person: any = f.people.admin, body?: any) {
  const r = await fetch("http://127.0.0.1:4100/api/v1" + path, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      ...(person ? { Authorization: `Bearer ${person.token}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, data: await r.json() };
}
beforeAll(async () => {
  f = await createRefundFixture();
});
beforeEach(async () => {
  const fixture = await paidRefundBooking(f);
  b = fixture.b;
  a = fixture.a;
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
    "insert into private.connect_accounts(user_id,platform_id,account_id,create_started_at,state,details_submitted,payouts_enabled,transfers_active,checked_at,synced_generation) values($1,$2,'acct_transfer_practitioner',now(),'ready',true,true,true,now(),1) on conflict(user_id) do update set state='ready',synced_generation=private.connect_accounts.generation,checked_at=now(),sync_error=null returning *",
    [f.people.practitioner.id, platform],
  );
});
afterEach(() => vi.unstubAllEnvs());
afterAll(async () => {
  if (f) {
    await pool.query(
      "delete from private.practitioner_transfers where booking_id=any($1::uuid[])",
      [f.bookings],
    );
    await pool.query("delete from private.connect_accounts where user_id=$1", [
      f.people.practitioner.id,
    ]);
    await removeRequesterStaffFixture(f, refs);
    await cleanupRefundFixture(f, { resources: refs });
  }
  await runtime.end();
  await pool.end();
}, 30000);
it("authorizes one immutable fee-only instruction and records provider acceptance without claiming bank payout", async () => {
  const t = await authorize(),
    again = await authorize();
  expect(again.id).toBe(t.id);
  const p = new Provider();
  expect(await dispatchTransfer(await claimTransfer(platform, t.id), p)).toBe(
    true,
  );
  expect(p.calls).toHaveLength(1);
  expect(p.calls[0]).toMatchObject({
    amount: 16000,
    captured_amount: 17500,
    destination_id: c.account_id,
    source_charge: "ch_" + a.id.replaceAll("-", ""),
  });
  expect((await read(t.id)).status).toBe("submitted");
  expect(
    (
      await one(pool, "select payout_status from public.bookings where id=$1", [
        b.id,
      ])
    ).payout_status,
  ).toBe("released");
  expect(
    await one(
      pool,
      "select id from public.payments where booking_id=$1 and kind='payout'",
      [b.id],
    ),
  ).toBeUndefined();
  expect(await claimTransfer(platform, t.id)).toBeNull();
});
it("blocks incomplete, future, stale readiness, altered capture and mismatched platform eligibility", async () => {
  const changes = [
    [
      "update public.bookings set status='confirmed' where id=$1",
      b.id,
      "update public.bookings set status='completed' where id=$1",
    ],
    [
      "update public.bookings set starts_at=now()+interval '1 hour',ends_at=now()+interval '2 hours' where id=$1",
      b.id,
      `update public.bookings set starts_at=now()-interval '${f.slot} days'-interval '4 hours',ends_at=now()-interval '${f.slot} days'-interval '1 hour' where id=$1`,
    ],
    [
      "update private.connect_accounts set generation=generation+1 where id=$1",
      c.id,
      "update private.connect_accounts set synced_generation=generation where id=$1",
    ],
    [
      "update private.payment_attempts set provider_account_id=null where id=$1",
      a.id,
      `update private.payment_attempts set provider_account_id='${platform}' where id=$1`,
    ],
  ] as const;
  for (const [set, id, reset] of changes) {
    await pool.query(set, [id]);
    await expect(authorize()).rejects.toMatchObject({ status: 409 });
    await pool.query(reset, [id]);
  }
});
it("requires matching live provider capture, source charge, connected account and transfer metadata", async () => {
  const t = await authorize();
  for (const field of ["intent", "charge", "account"]) {
    const p = new Provider();
    if (field === "intent") {
      const old = p.retrieveIntent.bind(p);
      p.retrieveIntent = async (id) => ({
        ...(await old(id)),
        amount_received: 1,
      });
    }
    if (field === "charge") {
      const old = p.retrieveCharge.bind(p);
      p.retrieveCharge = async (id) => ({
        ...(await old(id)),
        amount_refunded: 1,
      });
    }
    if (field === "account") {
      const old = p.retrieveAccount.bind(p);
      p.retrieveAccount = async (id) => ({
        ...(await old(id)),
        payouts_enabled: false,
      });
    }
    await expect(
      verifyTransferSource(p, await read(t.id)),
    ).rejects.toBeTruthy();
    expect(p.calls).toHaveLength(0);
  }
  const bad = new Provider(),
    old = bad.createTransfer.bind(bad);
  bad.createTransfer = async (t) => ({
    ...(await old(t)),
    destination: "acct_wrong",
  });
  expect(await dispatchTransfer(await claimTransfer(platform, t.id), bad)).toBe(
    false,
  );
  expect(await read(t.id)).toMatchObject({
    status: "held",
    error: "response_mismatch",
  });
});
it("serializes concurrent claims and checks a new case immediately before durable dispatch", async () => {
  const t = await authorize(),
    claims = await Promise.all([
      claimTransfer(platform, t.id),
      claimTransfer(platform, t.id),
    ]);
  expect(claims.filter(Boolean)).toHaveLength(1);
  const p = new Provider(),
    old = p.retrieveCharge.bind(p);
  p.retrieveCharge = async (id) => {
    await pool.query(
      "insert into public.cases(booking_id,reporter_id,category,description) values($1,$2,'dispute','Synthetic transfer race case')",
      [b.id, f.people.requester.id],
    );
    return old(id);
  };
  expect(await dispatchTransfer(claims.find(Boolean), p)).toBe(false);
  expect(p.calls).toHaveLength(0);
  expect((await read(t.id)).status).toBe("held");
});
it("retries a lost response with the original immutable instruction and never duplicates the transfer", async () => {
  const t = await authorize(),
    p = new Provider(),
    old = p.createTransfer.bind(p);
  let once = true;
  p.createTransfer = async (t) => {
    const result = await old(t);
    if (once) {
      once = false;
      throw Error("response lost");
    }
    return result;
  };
  expect(await dispatchTransfer(await claimTransfer(platform, t.id), p)).toBe(
    false,
  );
  const first = await read(t.id);
  expect(first.status).toBe("queued");
  expect(first.first_sent_at).toBeTruthy();
  expect(await claimTransfer(platform, t.id)).toBeNull();
  expect((await read(t.id)).attempts).toBe(first.attempts);
  await pool.query(
    "update private.practitioner_transfers set next_attempt_at=now() where id=$1",
    [t.id],
  );
  expect(await dispatchTransfer(await claimTransfer(platform, t.id), p)).toBe(
    true,
  );
  expect(p.calls.map((x) => x.id)).toEqual([t.id, t.id]);
  expect(p.results.size).toBe(1);
  expect((await read(t.id)).first_sent_at).toEqual(first.first_sent_at);
});
it("rechecks retry eligibility after waiting for the booking lock", async () => {
  const t = await authorize(),
    db = await pool.connect();
  let pending: ReturnType<typeof claimTransfer> | undefined;
  try {
    await db.query("begin");
    await db.query("select id from public.bookings where id=$1 for update", [
      b.id,
    ]);
    const pid = (await one(db, "select pg_backend_pid() pid")).pid;
    pending = claimTransfer(platform, t.id);
    await expect
      .poll(
        async () =>
          !!(await one(
            pool,
            "select 1 from pg_stat_activity where $1=any(pg_blocking_pids(pid)) and application_name='pitchside-admin-tools' and query like 'select * from public.bookings%for update'",
            [pid],
          )),
        { timeout: 3000 },
      )
      .toBe(true);
    await db.query(
      "update private.practitioner_transfers set next_attempt_at=now()+interval '5 minutes' where id=$1",
      [t.id],
    );
    await db.query("commit");
    expect(await pending).toBeNull();
    expect((await read(t.id)).attempts).toBe(0);
  } finally {
    await db.query("rollback");
    db.release();
    await pending;
  }
});
it("holds aged or exhausted uncertainty, prevents local cancellation, and reconciles exact existing evidence", async () => {
  const t = await authorize(),
    p = new Provider(),
    old = p.createTransfer.bind(p);
  p.createTransfer = async (t) => {
    await old(t);
    throw Error("response lost");
  };
  await dispatchTransfer(await claimTransfer(platform, t.id), p);
  await pool.query(
    "update private.practitioner_transfers set attempts=6,next_attempt_at=now() where id=$1",
    [t.id],
  );
  expect(await claimTransfer(platform, t.id)).toBeNull();
  const held = await read(t.id);
  await expect(
    recoverTransfer(t.id, actor(), {
      action: "cancel",
      expected_revision: held.revision,
    }),
  ).rejects.toMatchObject({ status: 409 });
  const candidate = [...p.results.keys()][0];
  expect(
    await recoverTransfer(
      t.id,
      actor(),
      {
        action: "reconcile",
        expected_revision: held.revision,
        candidate_id: candidate,
      },
      p,
    ),
  ).toEqual({ status: "submitted" });
  expect(p.calls).toHaveLength(1);
  await expect(
    recoverTransfer(
      t.id,
      actor(),
      {
        action: "reconcile",
        expected_revision: held.revision,
        candidate_id: "tr_other",
      },
      p,
    ),
  ).rejects.toMatchObject({ status: 409 });
  const second = await paidRefundBooking(f); // separate fixture for an aged unconfirmed instruction
  await pool.query(
    "update public.bookings set status='completed',payout_status='pending',starts_at=now()-$2*interval '1 day'-interval '4 hours',ends_at=now()-$2*interval '1 day'-interval '1 hour' where id=$1",
    [second.b.id, f.slot],
  );
  await pool.query(
    "update private.payment_attempts set provider_account_id=$2 where id=$1",
    [second.a.id, platform],
  );
  const id = randomUUID();
  refs.push(id);
  await authorizeTransfer(second.b.id, actor(), {
    request_id: id,
    acknowledge: true,
  });
  await pool.query(
    "update private.practitioner_transfers set first_sent_at=now()-interval '24 hours',source_charge='ch_aged' where id=$1",
    [id],
  );
  expect(await claimTransfer(platform, id)).toBeNull();
  expect((await read(id)).status).toBe("held");
});
it("fences expired send results and refuses stale reconciliation or revoked administrator MFA", async () => {
  const t = await authorize(),
    p = new Provider(),
    old = p.createTransfer.bind(p);
  p.createTransfer = async (t) => {
    const value = await old(t);
    await pool.query(
      "update private.practitioner_transfers set lease_until=now()-interval '1 second' where id=$1",
      [t.id],
    );
    return value;
  };
  expect(await dispatchTransfer(await claimTransfer(platform, t.id), p)).toBe(
    false,
  );
  await pool.query(
    "update private.practitioner_transfers set attempts=6,next_attempt_at=now() where id=$1",
    [t.id],
  );
  await claimTransfer(platform, t.id);
  const held = await read(t.id),
    candidate = [...p.results.keys()][0];
  await expect(
    recoverTransfer(
      t.id,
      actor(),
      {
        action: "reconcile",
        expected_revision: held.revision - 1,
        candidate_id: candidate,
      },
      p,
    ),
  ).rejects.toMatchObject({ status: 409 });
  const retrieve = p.retrieveTransfer.bind(p);
  p.retrieveTransfer = async (id) => {
    await pool.query(
      "update auth.mfa_factors set status='unverified' where user_id=$1",
      [actor().id],
    );
    return retrieve(id);
  };
  try {
    await expect(
      recoverTransfer(
        t.id,
        actor(),
        {
          action: "reconcile",
          expected_revision: held.revision,
          candidate_id: candidate,
        },
        p,
      ),
    ).rejects.toMatchObject({ status: 403 });
  } finally {
    await pool.query(
      "update auth.mfa_factors set status='verified' where user_id=$1",
      [actor().id],
    );
  }
  expect((await read(t.id)).status).toBe("held");
});
it("retains accepted financial truth and raises review if a case arrived after dispatch authorization", async () => {
  const t = await authorize(),
    p = new Provider(),
    old = p.createTransfer.bind(p);
  p.createTransfer = async (t) => {
    await pool.query(
      "update public.bookings set status='disputed',payout_status='paused' where id=$1",
      [b.id],
    );
    return old(t);
  };
  expect(await dispatchTransfer(await claimTransfer(platform, t.id), p)).toBe(
    true,
  );
  expect(
    await one(
      pool,
      "select status,payout_status from public.bookings where id=$1",
      [b.id],
    ),
  ).toEqual({ status: "disputed", payout_status: "released" });
  expect(
    await one(
      pool,
      "select id from private.outbox where resource_id=$1 and event_type='finance.reconciliation_mismatch'",
      [b.id],
    ),
  ).toBeTruthy();
});
it("reserves against refunds until a never-submitted instruction is cancelled, then allows a new reviewed instruction", async () => {
  const t = await authorize();
  expect((await refundRequests(b.id)).can_request).toBe(false);
  await expect(
    requestRefund(actor(), b.id, {
      request_id: randomUUID(),
      amount: 100,
      expected_remaining: 17500,
      reason: "Synthetic overlapping refund request",
    }),
  ).rejects.toMatchObject({ status: 409 });
  expect(
    await recoverTransfer(t.id, actor(), {
      action: "cancel",
      expected_revision: t.revision,
    }),
  ).toEqual({ status: "cancelled" });
  expect((await refundRequests(b.id)).can_request).toBe(true);
  expect((await authorize()).id).not.toBe(t.id);
});
it("rolls back transfer settlement if its notification cannot be committed", async () => {
  const t = await authorize();
  await pool.query(
    "alter table private.outbox add constraint test_transfer_atomic check(event_type<>'transfer.submitted') not valid",
  );
  try {
    await expect(
      dispatchTransfer(await claimTransfer(platform, t.id), new Provider()),
    ).rejects.toMatchObject({ code: "23514" });
    expect((await read(t.id)).status).toBe("dispatching");
    expect(
      (
        await one(
          pool,
          "select payout_status from public.bookings where id=$1",
          [b.id],
        )
      ).payout_status,
    ).toBe("pending");
  } finally {
    await pool.query(
      "alter table private.outbox drop constraint test_transfer_atomic",
    );
  }
});
it("delivers exact safe submitted/held emails and suppresses stale failure notices across SMTP, push and Supabase", async () => {
  const t = await authorize();
  await pool.query(
    "update private.practitioner_transfers set attempts=6 where id=$1",
    [t.id],
  );
  await claimTransfer(platform, t.id);
  const failed = await one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='transfer.failed'",
    [t.id],
  );
  expect(failed.recipient_ids).toContain(f.people.practitioner.id);
  expect(failed.recipient_ids).toContain(actor().id);
  const capture = await waitForNotificationCapture(
    failed.id,
    f.people.practitioner.id,
  );
  await waitForNotificationCapture(failed.id, actor().id);
  expect(capture.delivery.href).toBe(`/bookings/${b.id}`);
  expect(capture.delivery.body).toContain("needs review");
  expect(capture.delivery.body).not.toMatch(/acct_|ch_|pi_|PRIVATE/);
  const d = {
    ...capture.delivery,
    event_id: failed.id,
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
  await recoverTransfer(t.id, actor(), {
    action: "cancel",
    expected_revision: (await read(t.id)).revision,
  });
  expect(await canReceive(pool, d, "email")).toBe(false);
  expect(await canReceive(pool, d, "push")).toBe(false);
  expect(await direct()).toEqual([]);
  expect(
    await one(
      pool,
      `select n.id from public.notifications n where n.event_id=$1 and ${notificationVisibility}`,
      [failed.id],
    ),
  ).toBeUndefined();
  const next = await authorize();
  await dispatchTransfer(
    await claimTransfer(platform, next.id),
    new Provider(),
  );
  const e = await one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='transfer.submitted'",
    [next.id],
  );
  expect(e.recipient_ids).toEqual([f.people.practitioner.id]);
  const sent = await waitForNotificationCapture(e.id, f.people.practitioner.id);
  expect(sent.delivery.body).toContain("not confirmation of a bank payout");
});
it("uses actual MFA HTTP commands, rejects client amounts and protects queue/export and immutable bindings", async () => {
  for (const person of [
    null,
    f.people.password,
    f.people.requester,
    f.people.practitioner,
  ]) {
    for (const path of [
      "/admin/bookings/not-an-id/transfer",
      "/admin/transfers/not-an-id",
    ])
      expect((await api(path, person, { bad: true })).status).toBe(
        person ? 403 : 401,
      );
  }
  const id = randomUUID();
  refs.push(id);
  const body = { request_id: id, acknowledge: true };
  expect(
    (
      await api(`/admin/bookings/${b.id}/transfer`, f.people.admin, {
        ...body,
        amount: 1,
      })
    ).status,
  ).toBe(400);
  const created = await api(
    `/admin/bookings/${b.id}/transfer`,
    f.people.admin,
    body,
  );
  expect(created.status, JSON.stringify(created.data)).toBe(200);
  const q = await api(`/admin/queues/transfers?q=${b.id}&filter=all`);
  expect(q.status).toBe(200);
  expect(q.data.items).toHaveLength(1);
  expect(JSON.stringify(q.data)).not.toMatch(
    /acct_|payment_intent|source_charge|claim_token|PRIVATE/,
  );
  await expect(
    runtime.query(
      "update private.practitioner_transfers set amount=1 where id=$1",
      [id],
    ),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    runtime.query("delete from private.practitioner_transfers where id=$1", [
      id,
    ]),
  ).rejects.toMatchObject({ code: "42501" });
  for (const role of ["anon", "authenticated"])
    expect(
      (
        await one(
          pool,
          "select has_table_privilege($1,'private.practitioner_transfers','SELECT') allowed",
          [role],
        )
      ).allowed,
    ).toBe(false);
  const own = JSON.parse(
    (await buildAccountExport(pool, f.people.practitioner.id)).payload,
  ).sections.practitioner_transfers;
  expect(own.some((x: any) => x.id === id)).toBe(true);
  expect(JSON.stringify(own)).not.toMatch(/acct_|pi_|ch_|claim_token/);
  expect(
    JSON.parse((await buildAccountExport(pool, f.people.requester.id)).payload)
      .sections.practitioner_transfers,
  ).toEqual([]);
});
it("uses fixed source charge, fee, destination and idempotency key through the real Stripe SDK boundary", async () => {
  vi.stubEnv("PAYMENT_PROVIDER", "stripe_test");
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_offline");
  vi.stubEnv("STRIPE_ACCOUNT_ID", platform);
  vi.stubEnv("STRIPE_TRANSFERS_ENABLED", "true");
  const p = new Provider(),
    t = await authorize(),
    calls: any[] = [];
  const send = {
    ...(await read(t.id)),
    source_charge: "ch_" + a.id.replaceAll("-", ""),
  };
  const sdk = new StripeTransferProvider(
    Stripe.createFetchHttpClient(async (input, init) => {
      const url = String(input);
      calls.push({
        url,
        body: new URLSearchParams(String(init?.body ?? "")),
        headers: new Headers(init?.headers),
      });
      const value = url.endsWith("/account")
        ? { id: platform }
        : url.includes("/payment_intents/")
          ? await p.retrieveIntent(a.provider_object_id)
          : url.includes("/charges/")
            ? await p.retrieveCharge(send.source_charge)
            : url.includes("/accounts/")
              ? await p.retrieveAccount(c.account_id)
              : await p.createTransfer(send);
      return new Response(JSON.stringify(value), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }),
  );
  expect(await verifyTransferSource(sdk, send)).toBe(send.source_charge);
  await sdk.createTransfer(send);
  const call = calls.at(-1);
  expect(call.body.get("amount")).toBe("16000");
  expect(call.body.get("source_transaction")).toBe(send.source_charge);
  expect(call.body.get("destination")).toBe(c.account_id);
  expect(call.headers.get("Idempotency-Key")).toBe(
    `pitchside:transfer:${t.id}`,
  );
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_live_forbidden");
  expect(() => new StripeTransferProvider()).toThrow();
});

it("lets delegated finance authorize and cancel transfers but withdraws notices and stops dispatch after revocation", async () => {
  const passwordToken = await enrollFinanceRequester(f);
  await setRequesterFinance(f, true);
  const id = randomUUID();
  refs.push(id);
  const input = { request_id: id, acknowledge: true };
  expect(
    (
      await api(
        `/admin/bookings/${b.id}/transfer`,
        { token: passwordToken },
        input,
      )
    ).status,
  ).toBe(403);
  const created = await api(
    `/admin/bookings/${b.id}/transfer`,
    f.people.requester,
    input,
  );
  expect(created.status, JSON.stringify(created.data)).toBe(200);
  expect((await read(id)).authorized_by).toBe(f.people.requester.id);
  await pool.query(
    "update private.practitioner_transfers set attempts=6 where id=$1",
    [id],
  );
  expect(await claimTransfer(platform, id)).toBeNull();
  const failed = await one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='transfer.failed'",
    [id],
  );
  expect(failed.recipient_ids).toContain(f.people.requester.id);
  const staff = await waitForNotificationCapture(
    failed.id,
    f.people.requester.id,
  );
  const owner = await waitForNotificationCapture(
    failed.id,
    f.people.practitioner.id,
  );
  expect(staff.delivery.href).toBe(`/finance?tab=transfers&q=${b.id}`);
  expect(owner.delivery.href).toBe(`/bookings/${b.id}`);
  expect(staff.delivery.body).not.toMatch(/PRIVATE|acct_|ch_|pi_/);
  await assertFinanceNoticeAccess(f, failed.id, staff.delivery, true);
  await setRequesterFinance(f, false);
  await assertFinanceNoticeAccess(f, failed.id, staff.delivery, false);
  expect(
    await canReceive(
      pool,
      {
        ...owner.delivery,
        event_id: failed.id,
        user_id: f.people.practitioner.id,
        email: f.people.practitioner.email,
      },
      "email",
    ),
  ).toBe(true);
  const cancel = {
    action: "cancel",
    expected_revision: (await read(id)).revision,
  };
  expect(
    (await api(`/admin/transfers/${id}`, f.people.requester, cancel)).status,
  ).toBe(403);
  await setRequesterFinance(f, true);
  const canceled = await api(
    `/admin/transfers/${id}`,
    f.people.requester,
    cancel,
  );
  expect(canceled.status, JSON.stringify(canceled.data)).toBe(200);
  expect((await read(id)).status).toBe("cancelled");
  const next = randomUUID();
  refs.push(next);
  expect(
    (
      await api(`/admin/bookings/${b.id}/transfer`, f.people.requester, {
        request_id: next,
        acknowledge: true,
      })
    ).status,
  ).toBe(200);
  const claim = await claimTransfer(platform, next);
  expect(claim).toBeTruthy();
  const p = new Provider();
  const retrieve = p.retrieveAccount.bind(p);
  p.retrieveAccount = async (account) => {
    await setRequesterFinance(f, false);
    return retrieve(account);
  };
  expect(await dispatchTransfer(claim, p)).toBe(false);
  expect(p.calls).toHaveLength(0);
  expect(await read(next)).toMatchObject({
    status: "held",
    error: "authorizer_access_changed",
    first_sent_at: null,
  });
}, 45000);
