import { localDemoPassword } from "../scripts/lib/local-demo.ts";
import {
  balanceContext,
  recordDisputeBalances,
  readProviderBalances,
} from "../apps/api/src/payments/provider-balances.ts";
import fs from "node:fs";
import { parse } from "dotenv";
import pg from "pg";
import { deliverClaimedEmail } from "../apps/api/src/events.ts";
import { beforeAll, afterAll, it, expect, describe, vi } from "vitest";
import { randomUUID } from "node:crypto";
import Stripe from "stripe";
import { pool, one, rows, transaction, type DB } from "../apps/api/src/db.ts";
import { authAdmin, createAuthClient } from "../apps/api/src/auth.ts";
import {
  receiveProviderEvent,
  verifyProviderEvent,
  storeProviderEvent,
} from "../apps/api/src/payments/stripe-webhook.ts";
import { processProviderEvents } from "../apps/api/src/payments/provider-events.ts";
import {
  disputeEvent,
  chargebackContext,
} from "../apps/api/src/payments/provider-disputes.ts";
import { processEvents, deliverEmails } from "../apps/api/src/events.ts";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
import { deleteLocalCaptures } from "./helpers/local-captures.ts";
import { totp } from "./helpers/totp.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
const tag = randomUUID(),
  people: Record<string, any> = {},
  jobs: string[] = [],
  bookings: string[] = [],
  eventIds: string[] = [];
const stripe = new Stripe("sk_test_offline_signature_only");
let slot = 800,
  seq = Math.floor(Date.now() / 1000);
async function fixture(db: DB = pool) {
  const j = (await one(
    db,
    "insert into public.jobs(owner_id,payer_id,title,sport,county,venue,starts_at,arrival_at,ends_at,status) values($1,$1,$2,'Rugby','Dublin','Synthetic ground',now()+($3*interval '1 day'),now()+($3*interval '1 day')-interval '30 minutes',now()+($3*interval '1 day')+interval '2 hours','filled') returning *",
    [people.requester.id, `Balance QA ${tag}`, ++slot],
  ))!;
  const q = (await one(
    db,
    "insert into public.quotes(job_id,practitioner_id,amount,anonymous_label,status,job_version) values($1,$2,16000,'QA practitioner','accepted',1) returning id",
    [j.id, people.practitioner.id],
  ))!;
  const b = (await one(
    db,
    "insert into public.bookings(job_id,quote_id,requester_id,practitioner_id,payer_id,status,payment_status,payment_provider,fee,starts_at,ends_at,identity_revealed_at) select id,$2,$3,$4,$3,'confirmed','paid','stripe_test',16000,arrival_at,ends_at,now() from public.jobs where id=$1 returning *",
    [j.id, q.id, people.requester.id, people.practitioner.id],
  ))!;
  const a = (await one(
    db,
    "insert into private.payment_attempts(booking_id,provider_object_id,amount,currency,status) values($1,$2,17500,'eur','succeeded') returning *",
    [b.id, `pi_qa_${randomUUID().replaceAll("-", "")}`],
  ))!;
  await db.query(
    "insert into public.payments(booking_id,payer_id,kind,amount,status,provider,idempotency_key) values($1,$2,'fixture',17500,'paid','stripe_test',$3)",
    [b.id, b.payer_id, `stripe_test:${a.provider_object_id}:captured`],
  );
  if (db === pool) {
    jobs.push(j.id);
    bookings.push(b.id);
  }
  return { b, a };
}
function envelope(
  f: any,
  status = "needs_response",
  type = "charge.dispute.created",
  patch: any = {},
) {
  const id = `evt_qa_${randomUUID().replaceAll("-", "")}`;
  eventIds.push(id);
  return {
    id,
    object: "event",
    type,
    created: ++seq,
    livemode: false,
    data: {
      object: {
        id: `du_qa_${randomUUID().replaceAll("-", "")}`,
        object: "dispute",
        charge: "ch_synthetic",
        payment_intent: f.a.provider_object_id,
        amount: 17500,
        currency: "eur",
        status,
        evidence_details: { due_by: Math.floor(Date.now() / 1000) + 86400 },
        ...patch,
      },
    },
  };
}
async function send(e: any) {
  const raw = JSON.stringify(e),
    secret = process.env.STRIPE_WEBHOOK_SECRET!;
  return receiveProviderEvent(
    Buffer.from(raw),
    stripe.webhooks.generateTestHeaderString({ payload: raw, secret }),
    secret,
  );
}
async function run(e: any) {
  await send(e);
  await processProviderEvents();
}
async function stageSignedEvent(db: DB, e: any) {
  const raw = JSON.stringify(e),
    secret = process.env.STRIPE_WEBHOOK_SECRET!;
  const projected = verifyProviderEvent(
    Buffer.from(raw),
    stripe.webhooks.generateTestHeaderString({ payload: raw, secret }),
    secret,
  );
  await storeProviderEvent(db, projected, "webhook");
  return one(
    db,
    "select * from private.provider_events where id=$1 for update",
    [e.id],
  );
}
async function snapshot(id: string) {
  return one(pool, "select * from private.provider_disputes where id=$1", [id]);
}
async function notes(id: string) {
  return rows(
    pool,
    "select * from private.outbox where metadata->>'dispute_id'=$1 and event_type not in('chargeback.deadline_reminder','chargeback.deadline_passed') order by created_at",
    [id],
  );
}
async function api(path: string, who = "admin", method = "GET", body?: any) {
  const r = await fetch("http://127.0.0.1:4100/api/v1" + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(people[who] ? { Authorization: `Bearer ${people[who].token}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, data: await r.json() };
}
beforeAll(() => waitForSharedIPBudget({ api: 100, auth: 6, mfa: 3 }), 65000);
beforeAll(async () => {
  for (const name of ["requester", "practitioner", "admin"]) {
    const email = `balance-${name}-${tag}@example.test`,
      password = localDemoPassword();
    const a = await authAdmin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });
    expect(a.error).toBeNull();
    const id = a.data.user!.id;
    await pool.query(
      "insert into public.profiles(id,email,full_name,is_admin,is_practitioner,verification_status) values($1,$2,$3,$4,$5,'verified')",
      [
        id,
        email,
        `Balance QA ${name}`,
        name === "admin",
        name === "practitioner",
      ],
    );
    const c = createAuthClient(),
      l = await c.auth.signInWithPassword({ email, password });
    expect(l.error).toBeNull();
    let token = l.data.session!.access_token;
    if (name === "admin") {
      people.password = { id, token };
      const m = await c.auth.mfa.enroll({
        factorType: "totp",
        friendlyName: "Balance QA",
      });
      expect(m.error).toBeNull();
      const v = await c.auth.mfa.challengeAndVerify({
        factorId: m.data!.id,
        code: totp(m.data!.totp.secret),
      });
      expect(v.error).toBeNull();
      token = v.data!.access_token;
    }
    people[name] = { id, email, token };
  }
}, 30000);
afterAll(async () => {
  const captures = new Set<string>();
  await transaction(async (db) => {
    const es = (
      await rows(
        db,
        "select id from private.outbox where resource_id=any($1::uuid[]) or resource_id=any($3::uuid[]) or actor_id=any($3::uuid[]) or metadata->>'provider_event_id'=any($2::text[]) or metadata->>'dispute_id' in(select id from private.provider_disputes where attempt_id in(select id from private.payment_attempts where booking_id=any($1::uuid[]))) for update",
        [
          bookings,
          eventIds,
          [people.requester.id, people.practitioner.id, people.admin.id],
        ],
      )
    ).map((x: any) => x.id);
    for (const d of await rows(
      db,
      "select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id where (n.event_id=any($1::uuid[]) or n.user_id=any($2::uuid[])) and d.smtp_message_id is not null",
      [es, [people.requester.id, people.practitioner.id, people.admin.id]],
    )) {
      const c = await findLocalCapture(d);
      if (c.outcome === "matched") captures.add(c.capture_id);
    }
    await db.query(
      "delete from private.deliveries where notification_id in(select id from public.notifications where event_id=any($1::uuid[]))",
      [es],
    );
    await db.query(
      "delete from public.notifications where event_id=any($1::uuid[])",
      [es],
    );
    await db.query("delete from private.outbox where id=any($1::uuid[])", [es]);
    await db.query(
      "delete from private.audit where resource_id in(select id from public.cases where booking_id=any($1::uuid[]))",
      [bookings],
    );
    await db.query(
      "delete from private.provider_balance_entries where dispute_id in(select id from private.provider_disputes where attempt_id in(select id from private.payment_attempts where booking_id=any($1::uuid[])))",
      [bookings],
    );
    await db.query(
      "delete from private.schedule_receipts where split_part(key,':',1)='chargeback.deadline' and split_part(key,':',2) in(select id from private.provider_disputes where attempt_id in(select id from private.payment_attempts where booking_id=any($1::uuid[])))",
      [bookings],
    );
    await db.query(
      "delete from private.provider_disputes where attempt_id in(select id from private.payment_attempts where booking_id=any($1::uuid[]))",
      [bookings],
    );
    await db.query(
      "delete from private.provider_events where id=any($1::text[])",
      [eventIds],
    );
    await db.query(
      "delete from public.cases where booking_id=any($1::uuid[])",
      [bookings],
    );
    await db.query(
      "delete from private.payment_attempts where booking_id=any($1::uuid[])",
      [bookings],
    );
    await db.query(
      "delete from public.payments where booking_id=any($1::uuid[])",
      [bookings],
    );
    await db.query("delete from public.bookings where id=any($1::uuid[])", [
      bookings,
    ]);
    await db.query("delete from public.quotes where job_id=any($1::uuid[])", [
      jobs,
    ]);
    await db.query("delete from public.jobs where id=any($1::uuid[])", [jobs]);
    const userIds = [
      people.requester.id,
      people.practitioner.id,
      people.admin.id,
    ];
    await db.query(
      "delete from private.deliveries where notification_id in(select id from public.notifications where user_id=any($1::uuid[]))",
      [userIds],
    );
    await db.query(
      "delete from public.notifications where user_id=any($1::uuid[])",
      [userIds],
    );
    await db.query(
      "delete from private.audit where resource_id=any($1::uuid[]) or actor_id=any($1::uuid[])",
      [userIds],
    );
    await db.query("delete from public.profiles where id=any($1::uuid[])", [
      [people.requester.id, people.practitioner.id, people.admin.id],
    ]);
  });
  for (const who of ["requester", "practitioner", "admin"])
    await authAdmin.auth.admin.deleteUser(people[who].id);
  await deleteLocalCaptures(captures);
}, 30000);
function movement(dispute: string, patch: any = {}) {
  return {
    id: `txn_qa_${randomUUID().replaceAll("-", "")}`,
    object: "balance_transaction",
    source: dispute,
    amount: -17500,
    fee: 1500,
    net: -19000,
    currency: "eur",
    created: seq - 1,
    type: "adjustment",
    reporting_category: "dispute",
    status: "pending",
    ...patch,
  };
}
async function balanceFixture(patch: any = {}, db: DB = pool) {
  const f = await fixture(db),
    e: any = envelope(f, "needs_response", "charge.dispute.funds_withdrawn");
  e.data.object.balance_transactions = [movement(e.data.object.id, patch)];
  return { f, e, x: e.data.object.balance_transactions[0] };
}
async function entries(dispute: string) {
  return rows(
    pool,
    "select * from private.provider_balance_entries where dispute_id=$1 order by id",
    [dispute],
  );
}
async function receipt(id: string) {
  return one(pool, "select * from private.provider_events where id=$1", [id]);
}
async function journal(id: string, query: any = {}) {
  return transaction(async (db) => {
    await db.query(
      "set transaction isolation level repeatable read, read only",
    );
    return readProviderBalances(db, id, query);
  });
}
function revised(e: any, patch: any = {}, type = "charge.dispute.updated") {
  const id = `evt_qa_${randomUUID().replaceAll("-", "")}`;
  eventIds.push(id);
  return {
    ...e,
    id,
    type,
    created: ++seq,
    data: { object: { ...e.data.object, ...patch } },
  };
}
describe("Immutable provider dispute balance evidence", () => {
  it("records signed gross/fee/net once, minimizes personal fields and keeps service/payout holds", async () => {
    const { f, e, x } = await balanceFixture({
      description: "PRIVATE",
      fee_details: [{ description: "PRIVATE" }],
      metadata: { secret: "PRIVATE" },
    });
    await run(e);
    await run(e);
    await run(revised(e));
    expect((await receipt(e.id))?.status).toBe("processed");
    expect(JSON.stringify((await receipt(e.id))?.payload)).not.toContain(
      "PRIVATE",
    );
    expect(await entries(e.data.object.id)).toMatchObject([
      { id: x.id, amount: "-17500", fee: "1500", net: "-19000" },
    ]);
    expect(
      (await notes(e.data.object.id)).filter(
        (x) => x.event_type === "chargeback.funds_withdrawn",
      ),
    ).toHaveLength(1);
    expect(
      await one(
        pool,
        "select status,payout_status,payment_status from public.bookings where id=$1",
        [f.b.id],
      ),
    ).toMatchObject({
      status: "disputed",
      payout_status: "paused",
      payment_status: "paid",
    });
    expect(
      (
        await one(
          pool,
          "select count(*)::int n from public.payments where booking_id=$1",
          [f.b.id],
        )
      )?.n,
    ).toBe(1);
  });
  it("records reinstatement and negative returned fees without erasing the withdrawal", async () => {
    const { e, x } = await balanceFixture();
    await run(e);
    const credit = movement(e.data.object.id, {
      amount: 17500,
      fee: -1500,
      net: 19000,
      reporting_category: "dispute_reversal",
    });
    await run(
      revised(
        e,
        {
          status: "won",
          balance_transactions: [{ ...x, status: "available" }, credit],
        },
        "charge.dispute.funds_reinstated",
      ),
    );
    const d = await snapshot(e.data.object.id),
      j = await journal(d.case_id);
    expect(j?.totals).toEqual([
      { currency: "eur", entries: 2, amount: "0", fee: "0", net: "0" },
    ]);
    expect(
      (await entries(d.id)).find((b) => b.id === x.id)?.observed_status,
    ).toBe("pending");
    expect(d.status).toBe("won");
    expect(
      (await notes(d.id)).filter(
        (n) => n.event_type === "chargeback.funds_reinstated",
      ),
    ).toHaveLength(1);
  });
  it("ingests unseen movements from older signed snapshots without regressing status or deadline", async () => {
    const { e, x } = await balanceFixture();
    const newer = revised(
      e,
      {
        status: "won",
        evidence_details: { due_by: null },
        balance_transactions: [],
      },
      "charge.dispute.closed",
    );
    await run(newer);
    await run(e);
    expect(await snapshot(e.data.object.id)).toMatchObject({
      status: "won",
      evidence_due_at: null,
      revision: 1,
      last_event_id: newer.id,
    });
    expect(await entries(e.data.object.id)).toHaveLength(1);
  });
  it("rejects conflicting IDs atomically, persists review flags, and does not clear them on a later valid callback", async () => {
    const { e, x } = await balanceFixture();
    await run(e);
    const fresh = movement(e.data.object.id, {
        id: `txn_aaa_${randomUUID().replaceAll("-", "")}`,
      }),
      bad = revised(e, {
        balance_transactions: [fresh, { ...x, fee: 1499, net: -18999 }],
      });
    await run(bad);
    expect((await receipt(bad.id))?.error).toBe("balance_transaction_conflict");
    expect(await entries(e.data.object.id)).toHaveLength(1);
    await run(revised(e));
    expect((await snapshot(e.data.object.id)).balance_review_reason).toBe(
      "balance_transaction_conflict",
    );
  });
  it("prevents global transaction ID reuse across different dispute cases", async () => {
    const first = await balanceFixture(),
      second = await balanceFixture();
    await run(first.e);
    second.e.data.object.balance_transactions[0].id = first.x.id;
    await run(second.e);
    expect((await receipt(second.e.id))?.error).toBe(
      "balance_transaction_conflict",
    );
    expect(await entries(second.e.data.object.id)).toHaveLength(0);
  });
  it("quarantines malformed arithmetic, unsafe integers, source/category mismatches and duplicated snapshot IDs", async () => {
    for (const patch of [
      { net: -18999 },
      { amount: Number.MAX_SAFE_INTEGER + 1 },
      { source: "du_other" },
      { reporting_category: "refund" },
      { fee: 0.5 },
      { created: 0 },
      { currency: "EURO" },
      { type: "refund" },
    ]) {
      const { e } = await balanceFixture(patch);
      await run(e);
      expect((await receipt(e.id))?.error).toBe("invalid_balance_transaction");
      expect(await entries(e.data.object.id)).toHaveLength(0);
    }
    const { e, x } = await balanceFixture();
    e.data.object.balance_transactions.push(x);
    await run(e);
    expect((await receipt(e.id))?.error).toBe("invalid_balance_transaction");
  });
  it("requires matching movement evidence for funds events and bounds oversized snapshots", async () => {
    for (const payload of [undefined, [], null, Array(51).fill({})]) {
      const { e } = await balanceFixture();
      e.data.object.balance_transactions = payload;
      await run(e);
      expect((await receipt(e.id))?.error).toBe(
        "missing_or_invalid_balance_snapshot",
      );
    }
    const { e } = await balanceFixture({
      amount: 17500,
      fee: 0,
      net: 17500,
      reporting_category: "dispute_reversal",
    });
    await run(e);
    expect((await receipt(e.id))?.error).toBe(
      "balance_event_direction_mismatch",
    );
  });
  it("keeps foreign-currency signed facts separate and raises a persistent currency-conversion review", async () => {
    const { e } = await balanceFixture({ currency: "usd" });
    await run(e);
    const d = await snapshot(e.data.object.id),
      j = await journal(d.case_id);
    expect((await receipt(e.id))?.error).toBe(
      "balance_currency_conversion_requires_review",
    );
    expect(j?.totals).toEqual([
      {
        currency: "usd",
        entries: 1,
        amount: "-17500",
        fee: "1500",
        net: "-19000",
      },
    ]);
    expect(j?.review_reason).toBe(
      "balance_currency_conversion_requires_review",
    );
  });
  it("upgrades old minimized event projections on signed replay, including formerly ignored funds events", async () => {
    for (const state of ["processed", "ignored", "pending", "review"]) {
      const { e } = await balanceFixture();
      await send(e);
      const raw = JSON.stringify(e),
        v = verifyProviderEvent(
          Buffer.from(raw),
          stripe.webhooks.generateTestHeaderString({
            payload: raw,
            secret: process.env.STRIPE_WEBHOOK_SECRET!,
          }),
          process.env.STRIPE_WEBHOOK_SECRET!,
        );
      await pool.query(
        "update private.provider_events set payload=payload-'balance_transactions',fingerprint=$2,projection_version=1,status=$3,error='historical_review',attempts=5 where id=$1",
        [e.id, v.legacyFingerprint, state],
      );
      await send(e);
      const upgraded = await receipt(e.id);
      expect(upgraded?.projection_version).toBe(2);
      expect(upgraded?.payload.balance_transactions).toHaveLength(1);
      expect(upgraded?.status).toBe(state === "review" ? "review" : "pending");
      if (state === "review") {
        expect(upgraded?.error).toBe("historical_review");
        expect(upgraded?.attempts).toBe(5);
      } else {
        await processProviderEvents();
        expect(await entries(e.data.object.id)).toHaveLength(1);
      }
      await expect(
        send({
          ...e,
          data: {
            object: {
              ...e.data.object,
              balance_transactions: [
                {
                  ...e.data.object.balance_transactions[0],
                  fee: 0,
                  net: -17500,
                },
              ],
            },
          },
        }),
      ).rejects.toThrow("conflicts");
    }
  });
  it("paginates complete case-bound journal history and protects every role/MFA boundary", async () => {
    const { e } = await balanceFixture();
    e.data.object.balance_transactions = Array.from({ length: 27 }, () =>
      movement(e.data.object.id),
    );
    await run(e);
    const d = await snapshot(e.data.object.id),
      path = `/admin/cases/${d.case_id}/provider-balances`;
    const first = await api(path);
    expect(first.status).toBe(200);
    expect(first.data.items).toHaveLength(25);
    expect(first.data.total).toBe(27);
    const second = await api(path + `?after=${first.data.next_cursor}`);
    expect(second.status).toBe(200);
    expect(second.data.items).toHaveLength(2);
    expect(
      new Set([...first.data.items, ...second.data.items].map((x: any) => x.id))
        .size,
    ).toBe(27);
    const back = await api(path + `?before=${second.data.previous_cursor}`);
    expect(back.data.items.map((x: any) => x.id)).toEqual(
      first.data.items.map((x: any) => x.id),
    );
    const other = await balanceFixture();
    await run(other.e);
    const otherCase = (await snapshot(other.e.data.object.id)).case_id;
    expect(
      (
        await api(
          `/admin/cases/${otherCase}/provider-balances?after=${first.data.next_cursor}`,
        )
      ).status,
    ).toBe(400);
    for (const who of ["requester", "practitioner", "password", "anonymous"])
      expect((await api(path, who)).status).toBe(
        who === "anonymous" ? 401 : 403,
      );
    expect(
      (await api(`/admin/cases/${randomUUID()}/provider-balances`)).status,
    ).toBe(404);
  });
  it("enforces immutable runtime permissions and denies direct public-client journal access", async () => {
    const { e } = await balanceFixture();
    await run(e);
    const runtime = new pg.Pool({
      connectionString: parse(fs.readFileSync(".env.local")).DATABASE_URL,
    });
    try {
      expect(
        (
          await runtime.query(
            "select * from private.provider_balance_entries where dispute_id=$1",
            [e.data.object.id],
          )
        ).rowCount,
      ).toBe(1);
      await expect(
        runtime.query(
          "update private.provider_balance_entries set fee=0 where dispute_id=$1",
          [e.data.object.id],
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        runtime.query(
          "delete from private.provider_balance_entries where dispute_id=$1",
          [e.data.object.id],
        ),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await runtime.end();
    }
    for (const role of ["anon", "authenticated"])
      await transaction(async (db) => {
        await db.query(`set local role ${role}`);
        await expect(
          db.query("select * from private.provider_balance_entries"),
        ).rejects.toMatchObject({ code: "42501" });
      });
  });
  it("revalidates current administrator membership for immutable-fact inbox and local email", async () => {
    const { e } = await balanceFixture();
    await run(e);
    const event = (await notes(e.data.object.id)).find(
      (x) => x.event_type === "chargeback.funds_withdrawn",
    );
    expect(await balanceContext(pool, event, people.requester.id)).toBeNull();
    expect(
      (await balanceContext(pool, event, people.admin.id))?.href,
    ).toContain((await snapshot(e.data.object.id)).case_id);
    const readDelivery = () =>
      one(
        pool,
        "select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=$1 and n.user_id=$2 and d.channel='email'",
        [event.id, people.admin.id],
      );
    // Fanout and SMTP are bounded batches, shared with the live local worker.
    // Eight global cycles are not a completion barrier for this delivery.
    await expect
      .poll(
        async () => {
          await processEvents();
          await deliverEmails();
          return (await readDelivery())?.status;
        },
        { timeout: 15000, interval: 100 },
      )
      .toBe("accepted");
    const delivery = await readDelivery();
    expect((await findLocalCapture(delivery)).outcome).toBe("matched");
    await pool.query("update public.profiles set is_admin=false where id=$1", [
      people.admin.id,
    ]);
    try {
      expect(await balanceContext(pool, event, people.admin.id)).toBeNull();
    } finally {
      await pool.query("update public.profiles set is_admin=true where id=$1", [
        people.admin.id,
      ]);
    }
    const credit = movement(e.data.object.id, {
      amount: 17500,
      fee: 0,
      net: 17500,
      reporting_category: "dispute_reversal",
    });
    await run(
      revised(
        e,
        {
          status: "won",
          balance_transactions: [...e.data.object.balance_transactions, credit],
        },
        "charge.dispute.funds_reinstated",
      ),
    );
    expect(await balanceContext(pool, event, people.admin.id)).not.toBeNull(); // historical fact still true
  }, 30000);
  it("rolls back journal entries and notifications together on outbox failure", async () => {
    // Keep the signed receipt private to this transaction. Publishing it first
    // lets the live inbox worker claim it while this test takes booking locks in
    // isolation, creating a test-only event-row/booking lock inversion.
    const db = await pool.connect();
    try {
      await db.query("begin");
      const { e } = await balanceFixture({}, db),
        saved = await stageSignedEvent(db, e),
        f = await one(
          db,
          "select * from private.payment_attempts where provider_object_id=$1",
          [e.data.object.payment_intent],
        );
      const b = await one(
        db,
        "select * from public.bookings where id=$1 for update",
        [f.booking_id],
      );
      await db.query(
        "select id from private.payment_attempts where id=$1 for update",
        [f.id],
      );
      await db.query("savepoint test_failure");
      const original = db.query.bind(db),
        spy = vi.spyOn(db, "query").mockImplementation(((...args: any[]) => {
          if (
            typeof args[0] === "string" &&
            args[0].includes("insert into private.outbox") &&
            args[1]?.includes("chargeback.funds_withdrawn")
          )
            throw new Error("injected balance outbox failure");
          return (original as any)(...args);
        }) as any);
      try {
        await expect(disputeEvent(db, saved, f, b)).rejects.toThrow("injected");
      } finally {
        spy.mockRestore();
        await db.query("rollback to savepoint test_failure");
      }
      expect(
        await one(
          db,
          "select 1 from private.provider_balance_entries where dispute_id=$1",
          [e.data.object.id],
        ),
      ).toBeUndefined();
    } finally {
      await db.query("rollback");
      db.release();
    }
  });
});

it("records the financial journal and notification atomically using the real restricted runtime credentials", async () => {
  const runtime = new pg.Pool({
      connectionString: parse(fs.readFileSync(".env.local")).DATABASE_URL,
    }),
    db = await runtime.connect();
  try {
    await db.query("begin");
    const { e, x } = await balanceFixture({}, db);
    const event = await stageSignedEvent(db, e),
      a = await one(
        db,
        "select * from private.payment_attempts where provider_object_id=$1",
        [e.data.object.payment_intent],
      );
    const b = await one(
      db,
      "select * from public.bookings where id=$1 for update",
      [a.booking_id],
    );
    await db.query(
      "select id from private.payment_attempts where id=$1 for update",
      [a.id],
    );
    expect(await disputeEvent(db, event, a, b)).toBeNull();
    expect(
      await one(
        db,
        "select net from private.provider_balance_entries where id=$1",
        [x.id],
      ),
    ).toEqual({ net: "-19000" });
    expect(
      await one(
        db,
        "select event_type from private.outbox where metadata->>'balance_entry_id'=$1",
        [x.id],
      ),
    ).toEqual({ event_type: "chargeback.funds_withdrawn" });
  } finally {
    await db.query("rollback");
    db.release();
    await runtime.end();
  }
});
it("suppresses an already claimed movement email if the administrator loses access before SMTP", async () => {
  const { e } = await balanceFixture();
  await run(e);
  const event = (await notes(e.data.object.id)).find(
    (n) => n.event_type === "chargeback.funds_withdrawn",
  );
  let delivery: any;
  await transaction(async (db) => {
    await db.query("update private.outbox set processed_at=now() where id=$1", [
      event.id,
    ]);
    const n = await one(
      db,
      "insert into public.notifications(event_id,user_id,title,body,href,category) values($1,$2,'Provider movement','Review case','/admin?tab=cases','URGENT') returning id",
      [event.id, people.admin.id],
    );
    delivery = await one(
      db,
      "insert into private.deliveries(notification_id,user_id,channel,status,attempts,claim_token,claimed_at,lease_expires_at) values($1,$2,'email','sending',1,$3,now(),now()+interval '60 seconds') returning *",
      [n.id, people.admin.id, randomUUID()],
    );
  });
  await pool.query("update public.profiles set is_admin=false where id=$1", [
    people.admin.id,
  ]);
  try {
    const sender = vi.fn();
    await deliverClaimedEmail(delivery, sender);
    expect(sender).not.toHaveBeenCalled();
    expect(
      (
        await one(pool, "select status from private.deliveries where id=$1", [
          delivery.id,
        ])
      ).status,
    ).toBe("suppressed");
  } finally {
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      people.admin.id,
    ]);
  }
});
