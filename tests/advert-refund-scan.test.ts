import { beforeAll, afterAll, afterEach, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import express from "express";
import type { Server } from "node:http";
import Stripe from "stripe";
import { pool, one, rows, transaction, type DB } from "../apps/api/src/db.ts";
import { identify } from "../apps/api/src/auth.ts";
import { prepareAdvertOrder } from "../apps/api/src/payments/advert-orders.ts";
import {
  projectAdvertRefundEvent as project,
  storeAdvertRefundEvent,
  advertRefundEventTypes,
} from "../apps/api/src/payments/advert-refund-events.ts";
import { processAdvertEvent } from "../apps/api/src/payments/advert-events.ts";
import {
  advertRefundScanConfigured,
  advertRefundScanPolicy,
  StripeAdvertRefundScanProvider,
  claimAdvertRefundScan,
  commitAdvertRefundScanPage,
  failAdvertRefundScan,
  scanAdvertRefundEvents,
  retryAdvertRefundScan,
  advertRefundScanRoutes,
} from "../apps/api/src/payments/advert-refund-scan.ts";
import { financeNoticeContext } from "../apps/api/src/finance-notifications.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import {
  enrollFinanceRequester,
  setRequesterFinance,
  removeRequesterStaffFixture,
  assertFinanceNoticeAccess,
} from "./helpers/delegated-finance-fixture.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";

import {
  projectAdvertEvent,
  storeAdvertEvent,
} from "../apps/api/src/payments/advert-webhook.ts";
import { requestAdvertRefund } from "../apps/api/src/payments/advert-refund-instructions.ts";
import { executeAdvertRefund } from "../apps/api/src/payments/advert-refund-execution.ts";
import { processAdvertRefundEvent } from "../apps/api/src/payments/advert-refund-events.ts";
const projectAdvertRefundEvent = (e: any) => project(e, platform)!;
const platform = "acct_advert_refund_scan_test",
  runtime = runtimePool(),
  resources: string[] = [],
  eventIds: string[] = [];
let f: RefundFixture, aal1: string, server: Server, url: string;
const actor = (who = "requester") => ({
  ...f.people[who],
  mfa_verified: true,
  staff_permissions: who === "requester" ? ["finance"] : [],
  auth_session_id: JSON.parse(
    Buffer.from(f.people[who].token.split(".")[1], "base64url").toString(),
  ).session_id,
});
async function rollback(fn: (db: DB) => Promise<void>, connection = pool) {
  const db = await connection.connect();
  try {
    await db.query("begin");
    await fn(db);
  } finally {
    await db.query("rollback");
    db.release();
  }
}
async function run(db: DB = pool, patch: any = {}) {
  const now = Math.floor(Date.now() / 1000);
  const r = await one(
    db,
    "insert into private.advert_refund_recovery_runs(account_id,window_start,window_end,status) values($1,$2,$3,$4) returning *",
    [
      patch.account || platform,
      patch.start || now - 600,
      patch.end || now,
      patch.status || "pending",
    ],
  );
  if (db === pool) resources.push(r.id);
  return r;
}
function event(a: any = {}, created = Math.floor(Date.now() / 1000) - 300) {
  const id = "evt_scan_" + randomUUID().replaceAll("-", "");
  eventIds.push(id);
  return {
    id,
    type: "refund.updated",
    created,
    livemode: false,
    data: {
      object: {
        id: "re_" + randomUUID().replaceAll("-", ""),
        object: "refund",
        payment_intent:
          a.provider_object_id || "pi_" + randomUUID().replaceAll("-", ""),
        created,
        livemode: false,
        status: "succeeded",
        amount: a.amount || 4900,
        amount_received: a.amount || 4900,
        currency: "eur",
        metadata: {
          advert_order_id: a.id || randomUUID(),
          advert_refund_instruction_id: a.instruction_id || randomUUID(),
          private: "NEVER_STORE",
        },
        client_secret: "NEVER_STORE",
      },
    },
  } as any;
}
async function order(db: DB, age = 600, account = platform) {
  const j = await one(
    db,
    "insert into public.jobs(owner_id,payer_id,title,sport,county,venue,starts_at,arrival_at,ends_at,cover_type,status) values($1,$1,'Scan test advert','Rugby','Dublin','Synthetic ground',now()+interval '60 days',now()+interval '60 days',now()+interval '120 days','seasonal','awaiting_payment') returning *",
    [f.people.practitioner.id],
  );
  return one(
    db,
    "insert into private.advert_payment_orders(job_id,payer_id,target_cycle,job_version,amount,currency,duration_days,policy_version,platform_id,created_at) values($1,$2,1,1,4900,'eur',30,'scan-test',$3,clock_timestamp()-($4*interval '1 second')) returning *",
    [j.id, j.payer_id, account, age],
  );
}
async function prepared() {
  const j = await one(
    pool,
    "insert into public.jobs(owner_id,payer_id,title,sport,county,venue,starts_at,arrival_at,ends_at,cover_type,status) values($1,$1,'Scan settlement QA','Rugby','Dublin','Synthetic ground',now()+interval '60 days',now()+interval '60 days',now()+interval '120 days','seasonal','awaiting_payment') returning *",
    [f.people.practitioner.id],
  );
  f.jobs.push(j.id);
  const result = await prepareAdvertOrder(
    actor("practitioner"),
    j.id,
    { expected_cycle: 0, expected_version: 1 },
    {
      accountId: platform,
      async verifyAccount() {},
      async retrieveIntent() {
        throw Error("Unused");
      },
      async createIntent(a) {
        const id = "pi_scan_" + a.id.replaceAll("-", "");
        return {
          id,
          amount: a.amount,
          currency: a.currency,
          livemode: false,
          status: "requires_payment_method",
          metadata: { advert_order_id: a.id, job_id: a.job_id },
          client_secret: id + "_secret_TEST",
        };
      },
    },
  );
  return one(pool, "select * from private.advert_payment_orders where id=$1", [
    result.order_id,
  ]);
}
async function call(path = "", who = "requester", body?: any) {
  const r = await fetch(url + "/api/v1/admin/advert-refund-recovery" + path, {
    method: body ? "POST" : "GET",
    headers: {
      "content-type": "application/json",
      ...(who === "guest"
        ? {}
        : {
            authorization:
              "Bearer " + (who === "aal1" ? aal1 : f.people[who].token),
          }),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return {
    status: r.status,
    data: await r.json(),
    cache: r.headers.get("cache-control"),
  };
}
beforeAll(async () => {
  f = await createRefundFixture();
  aal1 = await enrollFinanceRequester(f);
  await setRequesterFinance(f, true);
  const app = express();
  app.use(express.json());
  app.use(identify);
  advertRefundScanRoutes(app);
  app.use((e: any, _q: any, r: any, _n: any) =>
    r.status(e.status || 400).json({ error: e.message }),
  );
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", r));
  url = "http://127.0.0.1:" + (server.address() as any).port;
}, 30000);
afterEach(() => vi.unstubAllEnvs());
afterAll(async () => {
  if (server) await new Promise<void>((r) => server.close(() => r()));
  await pool.query(
    "delete from private.advert_refund_recovery_runs where id=any($1::uuid[])",
    [resources],
  );
  if (f) {
    const es = await rows(
      pool,
      "select id from private.advert_refund_events where provider_event_id=any($1::text[])",
      [eventIds],
    );
    await pool.query(
      "update private.advert_refund_events set observation_id=null where id=any($1::uuid[])",
      [es.map((x) => x.id)],
    );
    await pool.query(
      "delete from private.advert_refund_observations where instruction_id in(select id from private.advert_refund_instructions where job_id=any($1::uuid[]))",
      [f.jobs],
    );
    await pool.query(
      "delete from private.advert_refund_events where id=any($1::uuid[])",
      [es.map((x) => x.id)],
    );
    for (const table of [
      "advert_refund_attempts",
      "advert_refund_executions",
      "advert_refund_decisions",
    ])
      await pool.query(
        `delete from private.${table} where instruction_id in(select id from private.advert_refund_instructions where job_id=any($1::uuid[]))`,
        [f.jobs],
      );
    const instructions = await rows(
      pool,
      "delete from private.advert_refund_instructions where job_id=any($1::uuid[]) returning id",
      [f.jobs],
    );
    const originalEvents = await rows(
      pool,
      "delete from private.advert_provider_events where job_id=any($1::uuid[]) returning id",
      [f.jobs],
    );
    resources.push(
      ...instructions.map((x) => x.id),
      ...originalEvents.map((x) => x.id),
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
    resources.push(...es.map((x) => x.id), ...orders.map((x) => x.id));
    await removeRequesterStaffFixture(f, resources);
    await cleanupRefundFixture(f, { resources });
    await pool.query(
      "delete from private.advert_refund_events where id=any($1::uuid[])",
      [es.map((x) => x.id)],
    );
  }
  await runtime.end();
  await pool.end();
}, 30000);

it("requires explicit local sandbox configuration without making provider calls", async () => {
  vi.stubEnv("STRIPE_ADVERT_REFUND_SCAN_ENABLED", "false");
  expect(advertRefundScanConfigured()).toBe(false);
  expect(await scanAdvertRefundEvents()).toEqual({ status: "disabled" });
  expect(() => new StripeAdvertRefundScanProvider()).toThrow(/not configured/);
  vi.stubEnv("STRIPE_ADVERT_REFUND_SCAN_ENABLED", "true");
  vi.stubEnv("PAYMENT_PROVIDER", "stripe_test");
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_live_forbidden");
  expect(advertRefundScanConfigured()).toBe(false);
});
it("uses the actual SDK for pinned account verification and bounded refund-only pagination", async () => {
  vi.stubEnv("STRIPE_ADVERT_REFUND_SCAN_ENABLED", "true");
  vi.stubEnv("PAYMENT_PROVIDER", "stripe_test");
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_offline_scan");
  vi.stubEnv("STRIPE_ACCOUNT_ID", platform);
  const calls: any[] = [];
  const sdk = new StripeAdvertRefundScanProvider(
    Stripe.createFetchHttpClient(async (url: any, init: any) => {
      const u = new URL(url);
      calls.push({ url: u, method: init.method, headers: init.headers });
      return new Response(
        JSON.stringify(
          u.pathname === "/v1/account"
            ? { id: platform }
            : { data: [], has_more: false },
        ),
        { headers: { "content-type": "application/json" } },
      );
    }),
  );
  await sdk.verifyAccount();
  await sdk.listEvents({ start: 100, end: 200, cursor: "evt_checkpoint" });
  expect(calls.map((c) => [c.method, c.url.pathname])).toEqual([
    ["GET", "/v1/account"],
    ["GET", "/v1/events"],
  ]);
  const q = calls[1].url.searchParams;
  expect(q.get("created[gte]")).toBe("100");
  expect(q.get("created[lte]")).toBe("200");
  expect(q.get("starting_after")).toBe("evt_checkpoint");
  expect(q.get("limit")).toBe("100");
  expect(
    [...q].filter(([k]) => k.startsWith("types[")).map(([, v]) => v),
  ).toEqual([...advertRefundEventTypes]);
  expect(q.has("delivery_success")).toBe(false);
  expect(JSON.stringify(calls)).not.toContain("Stripe-Account");
});
it("starts coverage at the oldest advert order, including unbound creation, using the database clock", async () =>
  rollback(async (db) => {
    expect(await claimAdvertRefundScan(db, platform)).toBeNull();
    const a = await order(db);
    expect(a.provider_object_id).toBeNull();
    const c = await claimAdvertRefundScan(db, platform);
    expect(Number(c.window_start)).toBe(
      Math.floor(new Date(a.created_at).getTime() / 1000),
    );
    const now = Number(
      (await one(db, "select extract(epoch from clock_timestamp()) epoch"))
        .epoch,
    );
    expect(now - Number(c.window_end)).toBeGreaterThanOrEqual(120);
    expect(now - Number(c.window_end)).toBeLessThan(122);
    expect(await claimAdvertRefundScan(db, platform)).toBeNull();
  }));
it("waits for the lag window instead of prematurely claiming new orders", async () =>
  rollback(async (db) => {
    await order(db, 10);
    expect(await claimAdvertRefundScan(db, platform)).toBeNull();
    expect(
      await rows(db, "select id from private.advert_refund_recovery_runs"),
    ).toHaveLength(0);
  }));
it("atomically covers mixed refund pages without importing unrelated booking events", async () =>
  rollback(async (db) => {
    await run(db);
    const c = await claimAdvertRefundScan(db, platform),
      relevant = event(),
      unrelated = event();
    unrelated.data.object.metadata = { booking_id: randomUUID() };
    expect(
      await commitAdvertRefundScanPage(db, c, {
        data: [relevant, unrelated],
        has_more: true,
      }),
    ).toBe(true);
    const r = await one(
      db,
      "select * from private.advert_refund_recovery_runs where id=$1",
      [c.id],
    );
    expect(r).toMatchObject({
      status: "pending",
      pages: 1,
      events_seen: 2,
      events_imported: 1,
      cursor: unrelated.id,
    });
    expect(
      await rows(
        db,
        "select id from private.advert_refund_events where provider_event_id=$1",
        [unrelated.id],
      ),
    ).toHaveLength(0);
    const imported = await one(
      db,
      "select * from private.advert_refund_events where provider_event_id=$1",
      [relevant.id],
    );
    expect(imported).toMatchObject({
      first_source: "provider_api",
      status: "pending",
    });
    expect(JSON.stringify(imported)).not.toContain("NEVER_STORE");
    const next = await claimAdvertRefundScan(db, platform);
    expect(next.window_end).toBe(c.window_end);
    expect(next.cursor).toBe(unrelated.id);
    await commitAdvertRefundScanPage(db, next, { data: [], has_more: false });
    expect(
      (
        await one(
          db,
          "select status from private.advert_refund_recovery_runs where id=$1",
          [c.id],
        )
      ).status,
    ).toBe("succeeded");
  }));
it("imports known object IDs even when their metadata is missing", async () =>
  rollback(async (db) => {
    const a = await order(db);
    const e = event(a);
    e.data.object.metadata = {};
    await db.query(
      "update private.advert_payment_orders set provider_object_id=$2 where id=$1",
      [a.id, e.data.object.payment_intent],
    );
    await run(db);
    const c = await claimAdvertRefundScan(db, platform);
    await commitAdvertRefundScanPage(db, c, { data: [e], has_more: false });
    expect(
      (
        await one(
          db,
          "select events_imported from private.advert_refund_recovery_runs where id=$1",
          [c.id],
        )
      ).events_imported,
    ).toBe(1);
  }));
it.each([
  "live",
  "connect",
  "context",
  "object_live",
  "unsupported",
  "outside",
  "unordered",
  "duplicate",
  "empty_more",
  "oversized",
])("rejects %s provider pages before advancing coverage", async (kind) =>
  rollback(async (db) => {
    await run(db);
    const c = await claimAdvertRefundScan(db, platform),
      e = event(),
      page: any = { data: [e], has_more: false };
    if (kind === "live") e.livemode = true;
    if (kind === "connect") e.account = "acct_connect";
    if (kind === "context") e.context = "acct_other_context";
    if (kind === "object_live") e.data.object.livemode = true;
    if (kind === "unsupported") e.type = "charge.succeeded";
    if (kind === "outside") e.created = Number(c.window_start) - 1;
    if (kind === "unordered") page.data.push(event({}, e.created + 1));
    if (kind === "duplicate") page.data.push(e);
    if (kind === "empty_more") {
      page.data = [];
      page.has_more = true;
    }
    if (kind === "oversized")
      page.data = Array.from({ length: 101 }, () => event());
    await expect(commitAdvertRefundScanPage(db, c, page)).rejects.toThrow();
    expect(
      (
        await one(
          db,
          "select pages from private.advert_refund_recovery_runs where id=$1",
          [c.id],
        )
      ).pages,
    ).toBe(0);
  }),
);
it("rolls back every import and provenance change on a conflicting last event", async () =>
  rollback(async (db) => {
    const first = event(),
      conflict = event();
    await storeAdvertRefundEvent(
      db,
      projectAdvertRefundEvent(conflict),
      platform,
      "webhook",
    );
    conflict.data.object.amount++;
    await run(db);
    const c = await claimAdvertRefundScan(db, platform);
    await db.query("savepoint page");
    await expect(
      commitAdvertRefundScanPage(db, c, {
        data: [first, conflict],
        has_more: false,
      }),
    ).rejects.toThrow(/conflicts/);
    await db.query("rollback to savepoint page");
    expect(
      await one(
        db,
        "select id from private.advert_refund_events where provider_event_id=$1",
        [first.id],
      ),
    ).toBeUndefined();
    expect(
      (
        await one(
          db,
          "select api_recovered_at from private.advert_refund_events where provider_event_id=$1",
          [conflict.id],
        )
      ).api_recovered_at,
    ).toBeNull();
    expect(
      (
        await one(
          db,
          "select pages from private.advert_refund_recovery_runs where id=$1",
          [c.id],
        )
      ).pages,
    ).toBe(0);
  }));
it("rejects earlier-page cycles while allowing distinct events with tied timestamps", async () =>
  rollback(async (db) => {
    await run(db);
    let c = await claimAdvertRefundScan(db, platform);
    const a = event(),
      b = event({}, a.created),
      d = event({}, a.created);
    await commitAdvertRefundScanPage(db, c, { data: [a, b], has_more: true });
    c = await claimAdvertRefundScan(db, platform);
    await db.query("savepoint page");
    await expect(
      commitAdvertRefundScanPage(db, c, { data: [d, a], has_more: false }),
    ).rejects.toMatchObject({ code: "23505" });
    await db.query("rollback to savepoint page");
    expect(
      await one(
        db,
        "select id from private.advert_refund_events where provider_event_id=$1",
        [d.id],
      ),
    ).toBeUndefined();
    await commitAdvertRefundScanPage(db, c, { data: [d], has_more: false });
    expect(
      (
        await one(
          db,
          "select events_seen from private.advert_refund_recovery_runs where id=$1",
          [c.id],
        )
      ).events_seen,
    ).toBe(3);
  }));
it("fences stale workers and rolls back evidence if a page write outlives its lease", async () =>
  rollback(async (db) => {
    await run(db);
    const c = await claimAdvertRefundScan(db, platform);
    expect(
      await commitAdvertRefundScanPage(
        db,
        { ...c, claim_token: randomUUID() },
        { data: [], has_more: false },
      ),
    ).toBe(false);
    await db.query(
      "update private.advert_refund_recovery_runs set lease_until=clock_timestamp()+interval '100 milliseconds' where id=$1",
      [c.id],
    );
    const e = event();
    const delayed = {
      query: async (sql: string, args: any[]) => {
        const result = await db.query(sql, args);
        if (sql.startsWith("insert into private.advert_refund_recovery_events"))
          await db.query("select pg_sleep(0.15)");
        return result;
      },
    } as unknown as DB;
    await db.query("savepoint page");
    await expect(
      commitAdvertRefundScanPage(delayed, c, { data: [e], has_more: false }),
    ).rejects.toThrow(/lease expired/);
    await db.query("rollback to savepoint page");
    expect(
      await one(
        db,
        "select id from private.advert_refund_events where provider_event_id=$1",
        [e.id],
      ),
    ).toBeUndefined();
    const next = await claimAdvertRefundScan(db, platform);
    expect(next.claim_token).not.toBe(c.claim_token);
    expect(next.cursor).toBeNull();
  }));
it.each(["account", "mixed_account", "retention"])(
  "holds %s gaps without silently skipping coverage or allowing retry",
  async (kind) =>
    rollback(async (db) => {
      if (kind === "mixed_account") await order(db, 600, "acct_other");
      const r = await run(db, {
        start:
          Math.floor(Date.now() / 1000) -
          (kind === "retention"
            ? advertRefundScanPolicy.retentionSeconds + 1
            : 600),
      });
      expect(
        await claimAdvertRefundScan(
          db,
          kind === "account" ? "acct_changed" : platform,
        ),
      ).toBeNull();
      expect(
        (
          await one(
            db,
            "select * from private.advert_refund_recovery_runs where id=$1",
            [r.id],
          )
        ).status,
      ).toBe("review");
      await expect(
        retryAdvertRefundScan(
          db,
          r.id,
          actor(),
          "Reviewed local provider coverage",
        ),
      ).rejects.toMatchObject({ status: 409 });
      expect(await claimAdvertRefundScan(db, platform)).toBeNull();
      expect(
        await rows(db, "select id from private.outbox where resource_id=$1", [
          r.id,
        ]),
      ).toHaveLength(1);
    }),
);
it("applies bounded backoff and preserves cursor, pages and counts through explicit retry", async () =>
  rollback(async (db) => {
    await run(db);
    let c = await claimAdvertRefundScan(db, platform);
    const e = event();
    await commitAdvertRefundScanPage(db, c, { data: [e], has_more: true });
    for (let i = 0; i < 5; i++) {
      c = await claimAdvertRefundScan(db, platform);
      expect(c).toBeTruthy();
      await failAdvertRefundScan(db, c);
      if (i < 4) {
        expect(await claimAdvertRefundScan(db, platform)).toBeNull();
        await db.query(
          "update private.advert_refund_recovery_runs set next_attempt_at=clock_timestamp() where id=$1",
          [c.id],
        );
      }
    }
    expect(
      await one(
        db,
        "select status,failures from private.advert_refund_recovery_runs where id=$1",
        [c.id],
      ),
    ).toEqual({ status: "failed", failures: 5 });
    await retryAdvertRefundScan(
      db,
      c.id,
      actor(),
      "Verified local provider availability",
    );
    c = await claimAdvertRefundScan(db, platform);
    expect(c).toMatchObject({
      cursor: e.id,
      pages: 1,
      events_seen: 1,
      events_imported: 1,
      failures: 0,
      retry_count: 1,
    });
  }));
it("preserves a one-hour overlap and never changes a successful run's coverage", async () =>
  rollback(async (db) => {
    const now = Math.floor(Date.now() / 1000);
    await order(db, 10000);
    const r = await run(db, { start: now - 10000, end: now - 1000 });
    // Seed completed historic evidence at INSERT; completed records cannot be edited.
    await db.query(
      "update private.advert_refund_recovery_runs set status='succeeded',finished_at=clock_timestamp()-interval '6 minutes' where id=$1",
      [r.id],
    );
    const c = await claimAdvertRefundScan(db, platform);
    expect(Number(c.window_start)).toBe(Number(r.window_end) - 3600);
    expect(Number(c.window_end)).toBeGreaterThan(Number(r.window_end));
    await db.query("savepoint immutable");
    await expect(
      db.query(
        "update private.advert_refund_recovery_runs set cursor='evt_tamper' where id=$1",
        [r.id],
      ),
    ).rejects.toMatchObject({ code: "42501" });
    await db.query("rollback to savepoint immutable");
  }));
it("uses actual restricted runtime writes and denies receipt mutation and browser access", async () => {
  await rollback(async (db) => {
    expect((await one(db, "select current_user name")).name).toBe(
      "pitchside_api",
    );
    await run(db);
    const c = await claimAdvertRefundScan(db, platform);
    await commitAdvertRefundScanPage(db, c, {
      data: [event()],
      has_more: false,
    });
    for (const sql of [
      "delete from private.advert_refund_recovery_runs",
      "update private.advert_refund_recovery_runs set window_start=1",
      "update private.advert_refund_recovery_events set event_created=0",
    ]) {
      await db.query("savepoint permission");
      await expect(db.query(sql)).rejects.toMatchObject({ code: "42501" });
      await db.query("rollback to savepoint permission");
    }
  }, runtime);
  for (const role of ["anon", "authenticated"])
    await rollback(async (db) => {
      await db.query(`set local role ${role}`);
      await expect(
        db.query("select * from private.advert_refund_recovery_runs"),
      ).rejects.toMatchObject({ code: "42501" });
    });
});
it("protects mounted read and retry routes with current finance MFA, strict input and read audit", async () => {
  const r = await run(pool, { status: "failed" });
  try {
    for (const who of ["guest", "practitioner", "aal1"]) {
      expect((await call("", who)).status).toBeGreaterThanOrEqual(400);
      expect(
        (
          await call("/" + r.id + "/retry", who, {
            reason: "Reviewed retry evidence",
          })
        ).status,
      ).toBeGreaterThanOrEqual(400);
    }
    const allowed = await call("?q=" + r.id);
    expect(allowed.status).toBe(200);
    expect(allowed.cache).toBe("no-store");
    expect(allowed.data.runs.map((x: any) => x.id)).toEqual([r.id]);
    expect((await call("?q=bad")).status).toBe(400);
    expect((await call("?account_id=" + platform)).status).toBe(400);
    expect(
      (
        await call("/" + r.id + "/retry", "requester", {
          reason: "Reviewed retry evidence",
          events: [],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call("/" + r.id + "/retry", "requester", {
          reason: "Reviewed retry evidence",
        })
      ).status,
    ).toBe(200);
    expect(
      await one(
        pool,
        "select status,retry_count from private.advert_refund_recovery_runs where id=$1",
        [r.id],
      ),
    ).toEqual({ status: "pending", retry_count: 1 });
  } finally {
    await pool.query(
      "delete from private.advert_refund_recovery_runs where id=$1",
      [r.id],
    );
  }
});
it("rechecks revoked finance authority after waiting for the domain lock", async () => {
  const r = await run(pool, { status: "failed" }),
    lock = await pool.connect();
  try {
    await lock.query("begin");
    await lock.query(
      "select id from private.advert_refund_recovery_runs where id=$1 for update",
      [r.id],
    );
    const request = call("/" + r.id + "/retry", "requester", {
      reason: "Reviewed provider availability",
    });
    await expect
      .poll(
        async () =>
          Number(
            (
              await one(
                pool,
                "select count(*) n from pg_stat_activity where wait_event_type='Lock' and query like 'select * from private.advert_refund_recovery_runs%'",
              )
            ).n,
          ),
        { timeout: 5000 },
      )
      .toBeGreaterThan(0);
    await setRequesterFinance(f, false);
    await lock.query("commit");
    expect((await request).status).toBe(403);
    expect(
      await one(
        pool,
        "select status,retry_count from private.advert_refund_recovery_runs where id=$1",
        [r.id],
      ),
    ).toEqual({ status: "failed", retry_count: 0 });
  } finally {
    await lock.query("rollback");
    lock.release();
    await setRequesterFinance(f, true);
    await pool.query(
      "delete from private.advert_refund_recovery_runs where id=$1",
      [r.id],
    );
  }
});
it("captures held, retry and resumed emails while suppressing obsolete phases and revoked staff", async () => {
  const r = await run();
  let c = await transaction((db) => claimAdvertRefundScan(db, platform));
  try {
    await pool.query(
      "update private.advert_refund_recovery_runs set failures=4 where id=$1",
      [r.id],
    );
    await transaction((db) => failAdvertRefundScan(db, c));
    async function notice(type: string) {
      const e = await one(
        pool,
        "select * from private.outbox where resource_id=$1 and event_type=$2 order by created_at desc limit 1",
        [r.id, type],
      );
      const captured = await waitForNotificationCapture(
        e.id,
        f.people.requester.id,
      );
      expect(captured.delivery.href).toBe(
        "/finance?tab=advert_refund_recovery&q=" + r.id,
      );
      expect(captured.delivery.body).toMatch(/advert/i);
      await assertFinanceNoticeAccess(f, e.id, captured.delivery, true);
      expect(
        await financeNoticeContext(pool, e, f.people.practitioner.id),
      ).toBeNull();
      return { e, ...captured };
    }
    const held = await notice("finance.reconciliation_mismatch");
    await transaction((db) =>
      retryAdvertRefundScan(db, r.id, actor(), "Checked sandbox availability"),
    );
    await assertFinanceNoticeAccess(f, held.e.id, held.delivery, false);
    const retried = await notice("finance.recovery_retried");
    await setRequesterFinance(f, false);
    await assertFinanceNoticeAccess(f, retried.e.id, retried.delivery, false);
    await setRequesterFinance(f, true);
    c = await transaction((db) => claimAdvertRefundScan(db, platform));
    await transaction((db) =>
      commitAdvertRefundScanPage(db, c, { data: [], has_more: false }),
    );
    await assertFinanceNoticeAccess(f, retried.e.id, retried.delivery, false);
    await notice("finance.recovery_resumed");
  } finally {
    await pool.query(
      "delete from private.advert_refund_recovery_runs where id=$1",
      [r.id],
    );
  }
}, 30000);
it("does not fetch events after account verification fails and stores only sanitized errors", async () => {
  const r = await run(),
    list = vi.fn(async () => ({ data: [], has_more: false }));
  try {
    expect(
      (
        await scanAdvertRefundEvents({
          accountId: platform,
          async verifyAccount() {
            throw Error("SECRET_PROVIDER_BODY");
          },
          listEvents: list,
        })
      ).status,
    ).toBe("retry_or_review");
    expect(list).not.toHaveBeenCalled();
    expect(
      await one(
        pool,
        "select error,failures from private.advert_refund_recovery_runs where id=$1",
        [r.id],
      ),
    ).toEqual({ error: "recovery_fetch_or_validation_failed", failures: 1 });
  } finally {
    await pool.query(
      "delete from private.advert_refund_recovery_runs where id=$1",
      [r.id],
    );
  }
});
it("discovers a lost refund creation, settles exactly once, and preserves webhook/API provenance", async () => {
  const a = await prepared();
  const capture: any = {
    id: "evt_capture_" + a.id.replaceAll("-", ""),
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
  const original = await transaction((db) =>
    storeAdvertEvent(db, projectAdvertEvent(capture), platform, "webhook"),
  );
  await processAdvertEvent(original.id);
  const instruction = await requestAdvertRefund(actor(), a.id, {
    request_id: randomUUID(),
    amount: 1500,
    expected_remaining: a.amount,
    reason: "Local refund scan lost response acceptance",
  });
  let object: any;
  const createRefund = vi.fn(async (r: any) => {
    object = {
      id: "re_scan_" + r.id.replaceAll("-", ""),
      object: "refund",
      payment_intent: r.object_id,
      amount: r.amount,
      currency: r.currency,
      status: "succeeded",
      created: Math.floor(Date.now() / 1000),
      metadata: {
        advert_refund_instruction_id: r.id,
        advert_order_id: r.order_id,
      },
    };
    throw Error("Lost provider response");
  });
  await expect(
    executeAdvertRefund(
      actor(),
      a.id,
      instruction.id,
      { action: "dispatch", expected_revision: 1 },
      {
        accountId: platform,
        async verifyAccount() {},
        createRefund,
        async retrieveRefund() {
          throw Error("Not used");
        },
      },
    ),
  ).rejects.toHaveProperty("status", 502);
  const e = event(a, Math.floor(Date.now() / 1000));
  e.type = "refund.created";
  e.data.object = object;
  e.request = {
    id: "req_original_refund",
    idempotency_key: "pitchside:advert-refund:" + instruction.id,
  };
  const r = await run();
  try {
    const provider = {
      accountId: platform,
      async verifyAccount() {},
      async listEvents() {
        return { data: [e], has_more: false };
      },
    };
    expect((await scanAdvertRefundEvents(provider)).status).toBe("page_saved");
    const receipt = await one(
      pool,
      "select * from private.advert_refund_events where provider_event_id=$1",
      [e.id],
    );
    expect(receipt.first_source).toBe("provider_api");
    expect(receipt.webhook_received_at).toBeNull();
    await processAdvertRefundEvent(receipt.id);
    await transaction((db) =>
      storeAdvertRefundEvent(
        db,
        projectAdvertRefundEvent(e),
        platform,
        "webhook",
      ),
    );
    await processAdvertRefundEvent(receipt.id);
    expect(
      await one(
        pool,
        "select status from private.advert_refund_executions where instruction_id=$1",
        [instruction.id],
      ),
    ).toEqual({ status: "succeeded" });
    expect(
      await rows(
        pool,
        "select id from public.payments where job_id=$1 and kind='refund'",
        [a.job_id],
      ),
    ).toHaveLength(1);
    expect(
      await rows(
        pool,
        "select id from public.payments where job_id=$1 and kind='advert'",
        [a.job_id],
      ),
    ).toHaveLength(1);
    expect(
      await one(
        pool,
        "select status from private.advert_payment_orders where id=$1",
        [a.id],
      ),
    ).toEqual({ status: "published" });
    const updated = await one(
      pool,
      "select * from private.advert_refund_events where id=$1",
      [receipt.id],
    );
    expect(updated.api_recovered_at).toBeTruthy();
    expect(updated.webhook_received_at).toBeTruthy();
    expect(createRefund).toHaveBeenCalledTimes(1);
    const notice = await one(
      pool,
      "select id from private.outbox where resource_id=$1 and event_type='advert.refund_updated' order by created_at desc limit 1",
      [a.id],
    );
    expect(
      (await waitForNotificationCapture(notice.id, a.payer_id)).delivery.href,
    ).toBe("/advert-payments/" + a.id);
  } finally {
    await pool.query(
      "delete from private.advert_refund_recovery_runs where id=$1",
      [r.id],
    );
  }
}, 30000);

it("keeps payment coverage and refund coverage independent", async () =>
  rollback(async (db) => {
    const a = await order(db);
    const payment = await one(
      db,
      "insert into private.advert_recovery_runs(account_id,window_start,window_end,status) values($1,1,2,'failed') returning id",
      [platform],
    );
    const refund = await claimAdvertRefundScan(db, platform);
    expect(Number(refund.window_start)).toBe(
      Math.floor(new Date(a.created_at).getTime() / 1000),
    );
    await commitAdvertRefundScanPage(db, refund, { data: [], has_more: false });
    expect(
      await one(
        db,
        "select status,window_start,window_end from private.advert_recovery_runs where id=$1",
        [payment.id],
      ),
    ).toEqual({ status: "failed", window_start: "1", window_end: "2" });
  }));
it("imports overlapping evidence without clearing an existing refund review", async () =>
  rollback(async (db) => {
    const e = event();
    const receipt = await storeAdvertRefundEvent(
      db,
      projectAdvertRefundEvent(e),
      platform,
      "webhook",
    );
    await db.query(
      "update private.advert_refund_events set status='review',error='missing_execution',processed_at=clock_timestamp() where id=$1",
      [receipt.id],
    );
    await run(db);
    const c = await claimAdvertRefundScan(db, platform);
    await commitAdvertRefundScanPage(db, c, { data: [e], has_more: false });
    expect(
      await one(
        db,
        "select status,error,first_source from private.advert_refund_events where id=$1",
        [receipt.id],
      ),
    ).toEqual({
      status: "review",
      error: "missing_execution",
      first_source: "webhook",
    });
    expect(
      await one(
        db,
        "select status,events_imported from private.advert_refund_recovery_runs where id=$1",
        [c.id],
      ),
    ).toEqual({ status: "succeeded", events_imported: 1 });
  }));
