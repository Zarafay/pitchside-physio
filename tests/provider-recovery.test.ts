import { localDemoPassword } from "../scripts/lib/local-demo.ts";
import {
  claimRecovery,
  commitRecoveryPage,
  failRecovery,
  recoverProviderEvents,
  recoveryStatus,
  retryRecovery,
  StripeRecoveryProvider,
  recoveryPolicy,
  recoveryNotificationContext,
} from "../apps/api/src/payments/provider-recovery.ts";
import {
  projectProviderEvent,
  storeProviderEvent,
} from "../apps/api/src/payments/stripe-webhook.ts";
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
const recoveryRunIds: string[] = [];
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
    [people.requester.id, `Recovery QA ${tag}`, ++slot],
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
    const email = `recovery-${name}-${tag}@example.test`,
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
        `Recovery QA ${name}`,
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
        friendlyName: "Recovery QA",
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
async function rollback(fn: (db: DB) => Promise<void>) {
  const db = await pool.connect();
  try {
    await db.query("begin");
    await fn(db);
  } finally {
    await db.query("rollback");
    db.release();
  }
}
async function recoveryRun(
  db: DB = pool,
  patch: { status?: string; start?: number; end?: number } = {},
) {
  const now = Math.floor(Date.now() / 1000);
  const r = await one(
    db,
    `insert into private.provider_recovery_runs(account_id,window_start,window_end,status) values('acct_recovery_qa',$1,$2,$3) returning *`,
    [
      patch.start || now - 600,
      patch.end || now - 120,
      patch.status || "pending",
    ],
  );
  if (db === pool) recoveryRunIds.push(r.id);
  return r;
}
function recoveredEvent(f: any, created = Math.floor(Date.now() / 1000) - 300) {
  const e = envelope(f);
  e.created = created;
  return e;
}
it("is disabled without explicit sandbox configuration and makes no HTTP call", async () => {
  vi.stubEnv("STRIPE_RECOVERY_ENABLED", "false");
  try {
    expect(await recoverProviderEvents()).toEqual({ status: "disabled" });
  } finally {
    vi.unstubAllEnvs();
  }
});
it("uses the actual SDK with bounded dates/cursor/types and verifies the pinned account", async () => {
  vi.stubEnv("STRIPE_RECOVERY_ENABLED", "true");
  vi.stubEnv("PAYMENT_PROVIDER", "stripe_test");
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_offline_recovery");
  vi.stubEnv("STRIPE_ACCOUNT_ID", "acct_recovery_qa");
  const calls: URL[] = [];
  const http = Stripe.createFetchHttpClient(async (url: any) => {
    const u = new URL(url);
    calls.push(u);
    return new Response(
      JSON.stringify(
        u.pathname === "/v1/account"
          ? { id: "acct_recovery_qa", object: "account" }
          : { object: "list", data: [], has_more: false, url: "/v1/events" },
      ),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  });
  try {
    const provider = new StripeRecoveryProvider(http);
    await provider.verifyAccount();
    await provider.listEvents({ start: 100, end: 200, cursor: "evt_previous" });
    expect(calls.map((u) => u.pathname)).toEqual(["/v1/account", "/v1/events"]);
    const q = calls[1].searchParams;
    expect(q.get("created[gte]")).toBe("100");
    expect(q.get("created[lte]")).toBe("200");
    expect(q.get("starting_after")).toBe("evt_previous");
    expect(q.get("limit")).toBe("100");
    expect(q.has("delivery_success")).toBe(false);
    expect([...q.values()]).toContain("charge.dispute.funds_reinstated");
    vi.stubEnv("STRIPE_ACCOUNT_ID", "acct_wrong");
    await expect(
      new StripeRecoveryProvider(http).verifyAccount(),
    ).rejects.toThrow("account mismatch");
  } finally {
    vi.unstubAllEnvs();
  }
});
it("commits a page with original event IDs, minimized data and explicit API provenance", async () =>
  rollback(async (db) => {
    const f = await fixture(db),
      r = await recoveryRun(db),
      c = await claimRecovery(db, r.account_id),
      e = recoveredEvent(f);
    (e.data.object as any).client_secret = "never-persist";
    (e.data.object as any).evidence = {
      customer_email_address: "private@example.test",
    };
    expect(
      await commitRecoveryPage(db, c, { data: [e] as any, has_more: true }),
    ).toBe(true);
    const saved = await one(
      db,
      "select * from private.provider_events where id=$1",
      [e.id],
    );
    expect(saved.first_source).toBe("provider_api");
    expect(saved.api_recovered_at).toBeTruthy();
    expect(saved.webhook_received_at).toBeNull();
    expect(JSON.stringify(saved)).not.toContain("never-persist");
    expect(JSON.stringify(saved)).not.toContain("private@example");
    const n = await one(
      db,
      "select * from private.provider_recovery_runs where id=$1",
      [r.id],
    );
    expect(n).toMatchObject({
      status: "pending",
      cursor: e.id,
      pages: 1,
      events_seen: 1,
    });
    const c2 = await claimRecovery(db, r.account_id);
    expect(c2.cursor).toBe(e.id);
    await commitRecoveryPage(db, c2, { data: [], has_more: false });
    expect(
      (
        await one(
          db,
          "select status from private.provider_recovery_runs where id=$1",
          [r.id],
        )
      ).status,
    ).toBe("succeeded");
  }));
it("deduplicates webhook and API evidence without erasing review status or its reason", async () =>
  rollback(async (db) => {
    const f = await fixture(db),
      e = recoveredEvent(f),
      p = projectProviderEvent(e as any);
    await storeProviderEvent(db, p, "webhook");
    await db.query(
      "update private.provider_events set status='review',error='held_by_operator' where id=$1",
      [e.id],
    );
    await recoveryRun(db);
    const c = await claimRecovery(db, "acct_recovery_qa");
    await commitRecoveryPage(db, c, { data: [e] as any, has_more: false });
    expect(
      await one(
        db,
        "select status,error,first_source,webhook_received_at is not null as signed,api_recovered_at is not null as recovered from private.provider_events where id=$1",
        [e.id],
      ),
    ).toEqual({
      status: "review",
      error: "held_by_operator",
      first_source: "webhook",
      signed: true,
      recovered: true,
    });
  }));
it("rejects a conflicting duplicate and rolls back the whole page and cursor", async () =>
  rollback(async (db) => {
    const f = await fixture(db),
      e = recoveredEvent(f),
      good = recoveredEvent(f);
    await storeProviderEvent(db, projectProviderEvent(e as any), "webhook");
    e.data.object.amount = 100;
    await recoveryRun(db);
    const c = await claimRecovery(db, "acct_recovery_qa");
    await db.query("savepoint page");
    await expect(
      commitRecoveryPage(db, c, { data: [good, e] as any, has_more: false }),
    ).rejects.toThrow("conflicts");
    await db.query("rollback to savepoint page");
    expect(
      await one(db, "select 1 from private.provider_events where id=$1", [
        good.id,
      ]),
    ).toBeUndefined();
    expect(
      await one(
        db,
        "select pages,status from private.provider_recovery_runs where id=$1",
        [c.id],
      ),
    ).toMatchObject({ pages: 0, status: "running" });
  }));
it("rejects live/Connect, unordered, out-of-window, repeated and malformed provider pages", async () =>
  rollback(async (db) => {
    const f = await fixture(db);
    await recoveryRun(db);
    const c = await claimRecovery(db, "acct_recovery_qa");
    const base = recoveredEvent(f),
      newer = recoveredEvent(f, base.created + 10);
    for (const page of [
      { data: [{ ...base, livemode: true }], has_more: false },
      { data: [{ ...base, account: "acct_connected" }], has_more: false },
      { data: [base, newer], has_more: false },
      { data: [base, base], has_more: false },
      {
        data: [{ ...base, created: Number(c.window_start) - 1 }],
        has_more: false,
      },
      { data: [], has_more: true },
      { data: null, has_more: false },
    ])
      await expect(commitRecoveryPage(db, c, page as any)).rejects.toThrow();
    expect(
      (
        await one(
          db,
          "select pages from private.provider_recovery_runs where id=$1",
          [c.id],
        )
      ).pages,
    ).toBe(0);
  }));
it("fences stale and expired workers while retaining the same cursor for the next claim", async () =>
  rollback(async (db) => {
    const f = await fixture(db);
    await recoveryRun(db);
    const old = await claimRecovery(db, "acct_recovery_qa");
    expect(await claimRecovery(db, "acct_recovery_qa")).toBeNull();
    await db.query(
      "update private.provider_recovery_runs set lease_until=clock_timestamp()-interval '1 second' where id=$1",
      [old.id],
    );
    expect(
      await commitRecoveryPage(db, old, {
        data: [recoveredEvent(f)] as any,
        has_more: false,
      }),
    ).toBe(false);
    const fresh = await claimRecovery(db, "acct_recovery_qa");
    expect(fresh.claim_token).not.toBe(old.claim_token);
    expect(await failRecovery(db, old)).toBe(false);
    expect(
      await commitRecoveryPage(db, old, { data: [], has_more: false }),
    ).toBe(false);
    expect(
      await commitRecoveryPage(db, fresh, { data: [], has_more: false }),
    ).toBe(true);
  }));
it("holds expired coverage and account changes without advancing a checkpoint", async () =>
  rollback(async (db) => {
    const r = await recoveryRun(db, {
      start: Math.floor(Date.now() / 1000) - 31 * 86400,
    });
    expect(await claimRecovery(db, r.account_id)).toBeNull();
    expect(
      await one(
        db,
        "select status,error from private.provider_recovery_runs where id=$1",
        [r.id],
      ),
    ).toMatchObject({ status: "review", error: "recovery_retention_gap" });
    await expect(
      retryRecovery(db, r.id, people.admin.id, "Verified account response"),
    ).rejects.toThrow("Only a failed");
    await db.query("delete from private.provider_recovery_runs where id=$1", [
      r.id,
    ]);
    const wrong = await recoveryRun(db);
    expect(await claimRecovery(db, "acct_different")).toBeNull();
    expect(
      (
        await one(
          db,
          "select error from private.provider_recovery_runs where id=$1",
          [wrong.id],
        )
      ).error,
    ).toBe("recovery_account_mismatch");
  }));
it("backs off and holds the fifth failure once, then audits an explicit retry", async () =>
  rollback(async (db) => {
    const r = await recoveryRun(db);
    for (let i = 0; i < 5; i++) {
      const c = await claimRecovery(db, r.account_id);
      expect(c).toBeTruthy();
      await failRecovery(db, c);
      if (i < 4) {
        expect(await claimRecovery(db, r.account_id)).toBeNull();
        await db.query(
          "update private.provider_recovery_runs set next_attempt_at=clock_timestamp()-interval '1 second' where id=$1",
          [r.id],
        );
      }
    }
    expect(
      await one(
        db,
        "select status,failures from private.provider_recovery_runs where id=$1",
        [r.id],
      ),
    ).toEqual({ status: "failed", failures: 5 });
    expect(await claimRecovery(db, r.account_id)).toBeNull();
    expect(
      (
        await one(
          db,
          "select count(*)::int n from private.outbox where metadata->>'recovery_run_id'=$1",
          [r.id],
        )
      ).n,
    ).toBe(1);
    await retryRecovery(
      db,
      r.id,
      people.admin.id,
      "Verified provider availability restored",
    );
    expect(
      await one(
        db,
        "select status,retry_count,failures from private.provider_recovery_runs where id=$1",
        [r.id],
      ),
    ).toEqual({ status: "pending", retry_count: 1, failures: 0 });
    expect(
      (
        await one(
          db,
          "select count(*)::int n from private.audit where resource_id=$1 and event='provider.recovery_retried'",
          [r.id],
        )
      ).n,
    ).toBe(1);
  }));
it("preserves an overlap and the fixed end boundary when scheduling the next scan", async () =>
  rollback(async (db) => {
    const f = await fixture(db);
    await db.query(
      "update private.payment_attempts set created_at=now()-interval '2 days' where id=$1",
      [f.a.id],
    );
    const old = await recoveryRun(db, {
      status: "succeeded",
      start: Math.floor(Date.now() / 1000) - 10000,
      end: Math.floor(Date.now() / 1000) - 7000,
    });
    await db.query(
      "update private.provider_recovery_runs set finished_at=now()-interval '10 minutes' where id=$1",
      [old.id],
    );
    const before = Number(
      (
        await one(
          db,
          "select floor(extract(epoch from clock_timestamp())) epoch",
        )
      ).epoch,
    );
    const c = await claimRecovery(db, old.account_id);
    const after = Number(
      (
        await one(
          db,
          "select floor(extract(epoch from clock_timestamp())) epoch",
        )
      ).epoch,
    );
    expect(Number(c.window_start)).toBe(
      Number(old.window_end) - recoveryPolicy.overlapSeconds,
    );
    // The worker deliberately uses the database clock. Docker/host clocks can
    // straddle an epoch second; compare against DB observations, not Date.now().
    expect(Number(c.window_end)).toBeGreaterThanOrEqual(
      before - recoveryPolicy.lagSeconds,
    );
    expect(Number(c.window_end)).toBeLessThanOrEqual(
      after - recoveryPolicy.lagSeconds,
    );
    await commitRecoveryPage(db, c, { data: [], has_more: false });
    expect(
      Number(
        (
          await one(
            db,
            "select window_end from private.provider_recovery_runs where id=$1",
            [c.id],
          )
        ).window_end,
      ),
    ).toBe(Number(c.window_end));
    expect(await claimRecovery(db, old.account_id)).toBeNull();
  }));
it("rejects cross-page cycles and a cursor that moves forward in provider time", async () =>
  rollback(async (db) => {
    const f = await fixture(db),
      a = recoveredEvent(f),
      b = recoveredEvent(f, a.created - 1);
    await recoveryRun(db);
    await commitRecoveryPage(db, await claimRecovery(db, "acct_recovery_qa"), {
      data: [a] as any,
      has_more: true,
    });
    await commitRecoveryPage(db, await claimRecovery(db, "acct_recovery_qa"), {
      data: [b] as any,
      has_more: true,
    });
    const c = await claimRecovery(db, "acct_recovery_qa");
    await expect(
      commitRecoveryPage(db, c, { data: [a] as any, has_more: false }),
    ).rejects.toThrow("sequence");
    const duplicate = { ...a, created: b.created };
    await db.query("savepoint page");
    await expect(
      commitRecoveryPage(db, c, { data: [duplicate] as any, has_more: false }),
    ).rejects.toThrow();
    await db.query("rollback to savepoint page");
    expect(
      await one(
        db,
        "select status,pages from private.provider_recovery_runs where id=$1",
        [c.id],
      ),
    ).toEqual({ status: "running", pages: 2 });
  }));
it("rolls back imported evidence if the database lease expires during a page write", async () =>
  rollback(async (db) => {
    const f = await fixture(db),
      e = recoveredEvent(f);
    await recoveryRun(db);
    const c = await claimRecovery(db, "acct_recovery_qa");
    await db.query(
      "update private.provider_recovery_runs set lease_until=clock_timestamp()+interval '100 milliseconds' where id=$1",
      [c.id],
    );
    const delayed = {
      query: async (sql: string, args: any[]) => {
        const result = await db.query(sql, args);
        if (sql.startsWith("insert into private.provider_recovery_events"))
          await db.query("select pg_sleep(0.15)");
        return result;
      },
    } as unknown as DB;
    await db.query("savepoint page");
    await expect(
      commitRecoveryPage(delayed, c, { data: [e] as any, has_more: false }),
    ).rejects.toThrow("lease expired");
    await db.query("rollback to savepoint page");
    expect(
      await one(db, "select 1 from private.provider_events where id=$1", [
        e.id,
      ]),
    ).toBeUndefined();
    expect(
      (
        await one(
          db,
          "select pages from private.provider_recovery_runs where id=$1",
          [c.id],
        )
      ).pages,
    ).toBe(0);
  }));
it("uses the real restricted database role for recovery writes and denies client access", async () => {
  const local = parse(fs.readFileSync(".env.local", "utf8")),
    runtime = new pg.Pool({ connectionString: local.DATABASE_URL });
  const db = await runtime.connect();
  try {
    await db.query("begin");
    expect((await one(db, "select current_user name")).name).toBe(
      "pitchside_api",
    );
    await recoveryRun(db);
    const c = await claimRecovery(db, "acct_recovery_qa");
    const e = recoveredEvent({
      a: { provider_object_id: "pi_recovery_permissions" },
    });
    expect(
      await commitRecoveryPage(db, c, { data: [e] as any, has_more: false }),
    ).toBe(true);
    await db.query("savepoint permissions");
    await expect(
      db.query("delete from private.provider_recovery_runs where id=$1", [
        c.id,
      ]),
    ).rejects.toMatchObject({ code: "42501" });
    await db.query("rollback to savepoint permissions");
    await expect(
      db.query(
        "update private.provider_recovery_events set event_created=0 where run_id=$1",
        [c.id],
      ),
    ).rejects.toMatchObject({ code: "42501" });
  } finally {
    await db.query("rollback");
    db.release();
    await runtime.end();
  }
  for (const role of ["anon", "authenticated"])
    await rollback(async (db) => {
      await db.query(`set local role ${role}`);
      await expect(
        db.query("select * from private.provider_recovery_runs"),
      ).rejects.toMatchObject({ code: "42501" });
    });
});
it("keeps raw provider failures out of durable errors and does not import from an unverified account", async () => {
  const r = await recoveryRun();
  let fetched = false;
  const result = await recoverProviderEvents({
    accountId: r.account_id,
    verifyAccount: async () => {
      throw new Error("sk_test_secret_do_not_persist");
    },
    listEvents: async () => {
      fetched = true;
      return { data: [], has_more: false };
    },
  });
  expect(result.status).toBe("retry_or_review");
  expect(fetched).toBe(false);
  const saved = await one(
    pool,
    "select * from private.provider_recovery_runs where id=$1",
    [r.id],
  );
  expect(saved.status).toBe("pending");
  expect(saved.pages).toBe(0);
  expect(JSON.stringify(saved)).not.toContain("secret_do_not_persist");
  await pool.query("delete from private.provider_recovery_runs where id=$1", [
    r.id,
  ]);
});
it("captures held/retry/resumed admin emails and suppresses obsolete or unauthorized notices", async () => {
  const r = await recoveryRun();
  let c = await transaction((db) => claimRecovery(db, r.account_id));
  await pool.query(
    "update private.provider_recovery_runs set failures=4 where id=$1",
    [r.id],
  );
  await transaction((db) => failRecovery(db, c));
  async function notice(type: string) {
    const event = await one(
      pool,
      "select * from private.outbox where resource_id=$1 and event_type=$2 order by created_at desc limit 1",
      [r.id, type],
    );
    expect(event).toBeTruthy();
    expect(
      await recoveryNotificationContext(pool, event, people.requester.id),
    ).toBeNull();
    expect(
      (await recoveryNotificationContext(pool, event, people.admin.id))?.href,
    ).toBe("/admin?tab=provider_events");
    let delivery: any;
    for (let i = 0; i < 20; i++) {
      await processEvents();
      await deliverEmails();
      delivery = await one(
        pool,
        "select d.*,n.href from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=$1 and n.user_id=$2 and d.channel='email'",
        [event.id, people.admin.id],
      );
      if (delivery?.status === "accepted") break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(delivery?.status).toBe("accepted");
    expect((await findLocalCapture(delivery)).outcome).toBe("matched");
    return event;
  }
  const held = await notice("finance.reconciliation_mismatch");
  await transaction((db) =>
    retryRecovery(
      db,
      r.id,
      people.admin.id,
      "Provider availability checked for local test",
    ),
  );
  expect(
    await recoveryNotificationContext(pool, held, people.admin.id),
  ).toBeNull();
  const retry = await notice("finance.recovery_retried");
  await pool.query("update public.profiles set is_admin=false where id=$1", [
    people.admin.id,
  ]);
  try {
    expect(
      await recoveryNotificationContext(pool, retry, people.admin.id),
    ).toBeNull();
  } finally {
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      people.admin.id,
    ]);
  }
  c = await transaction((db) => claimRecovery(db, r.account_id));
  await transaction((db) =>
    commitRecoveryPage(db, c, { data: [], has_more: false }),
  );
  expect(
    await recoveryNotificationContext(pool, retry, people.admin.id),
  ).toBeNull();
  await notice("finance.recovery_resumed");
  // Retain notifications for normal teardown, release the singleton slot.
  await pool.query("delete from private.provider_recovery_runs where id=$1", [
    r.id,
  ]);
});
it("serializes competing workers and recovers a missed dispute through the normal processing path", async () => {
  const f = await fixture(),
    r = await recoveryRun(),
    e = recoveredEvent(f);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const provider = {
    accountId: r.account_id,
    verifyAccount: async () => {},
    listEvents: async () => {
      calls++;
      await gate;
      return { data: [e] as any, has_more: false };
    },
  };
  const a = recoverProviderEvents(provider);
  for (let i = 0; i < 30 && calls === 0; i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  expect(calls).toBe(1);
  expect((await recoverProviderEvents(provider)).status).toBe("idle");
  release();
  expect((await a).status).toBe("page_saved");
  await processProviderEvents();
  const dispute = await snapshot(e.data.object.id);
  expect(dispute.status).toBe("needs_response");
  await send(e);
  await processProviderEvents();
  expect((await snapshot(dispute.id)).revision).toBe(1);
  expect(
    await one(
      pool,
      "select api_recovered_at is not null a,webhook_received_at is not null w from private.provider_events where id=$1",
      [e.id],
    ),
  ).toEqual({ a: true, w: true });
  // Keep later dedicated scenarios independent of the scheduling interval.
  await pool.query("delete from private.audit where resource_id=$1", [r.id]);
  await pool.query("delete from private.provider_recovery_runs where id=$1", [
    r.id,
  ]);
});
it("suppresses an already claimed recovery incident after the administrator queues a retry", async () => {
  let delivery: any, r: any;
  await transaction(async (db) => {
    r = await recoveryRun(db);
    recoveryRunIds.push(r.id);
    const c = await claimRecovery(db, r.account_id);
    await db.query(
      "update private.provider_recovery_runs set failures=4 where id=$1",
      [r.id],
    );
    await failRecovery(db, c);
    const e = await one(
      db,
      "select id from private.outbox where resource_id=$1",
      [r.id],
    );
    await db.query("update private.outbox set processed_at=now() where id=$1", [
      e.id,
    ]);
    const n = await one(
      db,
      "insert into public.notifications(event_id,user_id,title,body,href,category) values($1,$2,'Recovery held','Review scan','/admin?tab=provider_events','URGENT') returning id",
      [e.id, people.admin.id],
    );
    delivery = await one(
      db,
      "insert into private.deliveries(notification_id,user_id,channel,status,attempts,claim_token,claimed_at,lease_expires_at) values($1,$2,'email','sending',1,$3,now(),now()+interval '60 seconds') returning *",
      [n.id, people.admin.id, randomUUID()],
    );
  });
  await transaction((db) =>
    retryRecovery(
      db,
      r.id,
      people.admin.id,
      "Verified synthetic recovery availability",
    ),
  );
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
  await pool.query("delete from private.provider_recovery_runs where id=$1", [
    r.id,
  ]);
});
it("shows recovery only to current MFA administrators and audits retry without accepting provider data", async () => {
  const r = await recoveryRun(pool, { status: "failed" });
  for (const who of ["anonymous", "requester", "practitioner", "password"]) {
    expect([401, 403]).toContain(
      (await api("/admin/provider-recovery", who)).status,
    );
    expect([401, 403]).toContain(
      (
        await api(`/admin/provider-recovery/${r.id}/retry`, who, "POST", {
          reason: "Verified recovery retry",
        })
      ).status,
    );
  }
  const result = await api("/admin/provider-recovery");
  expect(result.status).toBe(200);
  expect(result.data.enabled).toBe(false);
  expect(JSON.stringify(result.data)).not.toContain("claim_token");
  expect(
    (
      await api(`/admin/provider-recovery/${r.id}/retry`, "admin", "POST", {
        reason: "Verified recovery retry",
        events: [{ amount: 1 }],
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await api(`/admin/provider-recovery/${r.id}/retry`, "admin", "POST", {
        reason: "Verified recovery retry",
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await api(`/admin/provider-recovery/${r.id}/retry`, "admin", "POST", {
        reason: "Verified recovery retry",
      })
    ).status,
  ).toBe(409);
});
afterAll(async () => {
  const captures = new Set<string>();
  await transaction(async (db) => {
    const es = (
      await rows(
        db,
        "select id from private.outbox where resource_id=any($1::uuid[]) or resource_id=any($3::uuid[]) or actor_id=any($3::uuid[]) or metadata->>'provider_event_id'=any($2::text[]) or metadata->>'dispute_id' in(select id from private.provider_disputes where attempt_id in(select id from private.payment_attempts where booking_id=any($1::uuid[]))) for update",
        [
          [...bookings, ...recoveryRunIds],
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
      "delete from private.audit where resource_id=any($1::uuid[])",
      [recoveryRunIds],
    );
    await db.query(
      "delete from private.provider_recovery_runs where id=any($1::uuid[])",
      [recoveryRunIds],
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
