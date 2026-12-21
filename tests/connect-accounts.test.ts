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
import express from "express";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import {
  prepareConnectAccount,
  connectOnboarding,
  claimConnectSync,
  syncConnectAccount,
  requestConnectRefresh,
  applyConnectInvalidations,
  readConnectAccount,
} from "../apps/api/src/payments/connect-accounts.ts";
import {
  connectSnapshot,
  StripeConnectProvider,
  type ConnectProvider,
} from "../apps/api/src/payments/connect-provider.ts";
import {
  receiveConnectEvent,
  connectWebhookRoutes,
} from "../apps/api/src/payments/connect-webhook.ts";
import { rateLimitKey } from "../apps/api/src/rate-limit.ts";
import { connectNoticeContext } from "../apps/api/src/payments/connect-notifications.ts";
import { canReceive } from "../apps/api/src/events.ts";
import { notificationVisibility } from "../apps/api/src/operations-alerts.ts";
import { deletionHolds } from "../apps/api/src/deletion-requests.ts";
import { buildAccountExport } from "../apps/api/src/account-export.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
let f: RefundFixture;
const resources: string[] = [],
  events: string[] = [];
const runtime = runtimePool();
const platformId = "acct_connect_test_platform",
  secret = "whsec_connect_offline_test";
const stripe = new Stripe("sk_test_signature_only");
const who = () => f.people.practitioner;
function snapshot(id: string, accountId: string, state = "action_required") {
  return {
    id: accountId,
    object: "account",
    type: "express",
    country: "IE",
    metadata: { pitchside_connect_id: id },
    details_submitted: state !== "action_required",
    payouts_enabled: state === "ready",
    capabilities: { transfers: state === "ready" ? "active" : "pending" },
    requirements: {
      currently_due: state === "action_required" ? ["external_account"] : [],
      past_due: [],
      pending_verification:
        state === "pending" ? ["individual.verification.document"] : [],
      disabled_reason:
        state === "pending" ? "requirements.pending_verification" : null,
    },
    external_accounts: {
      data: [
        { account_number: "DO_NOT_STORE", routing_number: "PRIVATE_BANK" },
      ],
    },
    individual: { first_name: "PRIVATE_IDENTITY" },
  };
}
class Fake implements ConnectProvider {
  platformId = platformId;
  accountId = `acct_qa_${randomUUID().replaceAll("-", "")}`;
  localId = "";
  state = "action_required";
  created: string[] = [];
  async verifyPlatform() {}
  async createAccount(id: string) {
    this.localId = id;
    this.created.push(id);
    return snapshot(id, this.accountId, this.state);
  }
  async listExternalAccounts() {
    return { object: "list", has_more: false, data: [] };
  }
  async retrieveAccount(id: string) {
    return snapshot(this.localId, id, this.state);
  }
  async createLink() {
    return {
      url: "https://connect.stripe.com/setup/test-only",
      expires_at: Math.floor(Date.now() / 1000) + 300,
    };
  }
}
async function bind(p = new Fake()) {
  const a = await prepareConnectAccount(who(), p);
  resources.push(a.id);
  return { a, p };
}
async function refresh(a: any, p: Fake) {
  await requestConnectRefresh(who());
  const c = await claimConnectSync(p.platformId, a.id);
  expect(c).toBeTruthy();
  return syncConnectAccount(c, p);
}
function envelope(accountId: string, patch: any = {}) {
  const id = `evt_qa_${randomUUID().replaceAll("-", "")}`;
  events.push(id);
  return {
    id,
    object: "event",
    type: "account.updated",
    account: accountId,
    created: Math.floor(Date.now() / 1000),
    livemode: false,
    data: {
      object: {
        id: accountId,
        object: "account",
        payouts_enabled: false,
        individual: { first_name: "PRIVATE_IDENTITY" },
      },
    },
    ...patch,
  };
}
async function send(e: any) {
  const payload = JSON.stringify(e);
  return receiveConnectEvent(
    Buffer.from(payload),
    stripe.webhooks.generateTestHeaderString({ payload, secret }),
    secret,
    platformId,
  );
}
async function clear() {
  if (!f) return;
  resources.push(
    ...(
      await rows(
        pool,
        "select t.id from private.connect_transitions t join private.connect_accounts a on a.id=t.connect_id where a.user_id=$1",
        [who().id],
      )
    ).map((x) => x.id),
  );
  await pool.query(
    "delete from private.connect_transitions where connect_id in(select id from private.connect_accounts where user_id=$1)",
    [who().id],
  );
  await pool.query(
    "delete from private.connect_destination_changes where connect_id in(select id from private.connect_accounts where user_id=$1)",
    [who().id],
  );
  await pool.query(
    "delete from private.connect_destination_snapshots where connect_id in(select id from private.connect_accounts where user_id=$1)",
    [who().id],
  );
  await pool.query("delete from private.connect_accounts where user_id=$1", [
    who().id,
  ]);
}
beforeAll(async () => {
  f = await createRefundFixture();
});
beforeEach(clear);
afterEach(() => vi.unstubAllEnvs());
afterAll(async () => {
  await clear();
  if (f)
    await pool.query(
      "delete from private.rate_limit_buckets where key_hash=$1",
      [
        rateLimitKey(
          process.env.RATE_LIMIT_SECRET!,
          "user:connect-command:v1",
          who().id,
        ),
      ],
    );
  await pool.query(
    "delete from private.connect_webhooks where id=any($1::text[])",
    [events],
  );
  if (f) await cleanupRefundFixture(f, { resources });
  await runtime.end();
  await pool.end();
}, 30000);

it("reuses one durable account creation and refuses changed platform or expired idempotency recovery", async () => {
  const { a, p } = await bind();
  expect((await prepareConnectAccount(who(), p)).account_id).toBe(a.account_id);
  expect(p.created).toEqual([a.id]);
  const other = new Fake();
  other.platformId = "acct_other";
  await expect(prepareConnectAccount(who(), other)).rejects.toMatchObject({
    status: 409,
  });
  expect(other.created).toEqual([]);
  await clear();
  const bad = new Fake();
  bad.createAccount = async (id) => {
    bad.created.push(id);
    throw Error("uncertain network outcome");
  };
  await expect(prepareConnectAccount(who(), bad)).rejects.toMatchObject({
    status: 503,
  });
  await expect(prepareConnectAccount(who(), bad)).rejects.toMatchObject({
    status: 503,
  });
  expect(bad.created[0]).toBe(bad.created[1]);
  resources.push(bad.created[0]);
  await pool.query(
    "update private.connect_accounts set create_started_at=now()-interval '24 hours' where user_id=$1",
    [who().id],
  );
  await expect(prepareConnectAccount(who(), bad)).rejects.toMatchObject({
    status: 409,
  });
  expect(bad.created).toHaveLength(2);
  expect(
    (await one(
      pool,
      "select create_error from private.connect_accounts where user_id=$1",
      [who().id],
    ))!.create_error,
  ).toBe("review_required");
});
it("fences concurrent preparation and withholds hosted links after suspension during provider work", async () => {
  const p = new Fake();
  const original = p.createAccount.bind(p);
  let started!: () => void, release!: () => void;
  const begun = new Promise<void>((r) => (started = r)),
    gate = new Promise<void>((r) => (release = r));
  p.createAccount = async (id) => {
    started();
    await gate;
    return original(id);
  };
  const pending = prepareConnectAccount(who(), p);
  await begun;
  await expect(prepareConnectAccount(who(), p)).rejects.toMatchObject({
    status: 409,
  });
  release();
  const a = await pending;
  resources.push(a.id);
  expect(p.created).toHaveLength(1);
  p.createLink = async () => {
    await pool.query(
      "update public.profiles set verification_status='suspended' where id=$1",
      [who().id],
    );
    return {
      url: "https://connect.stripe.com/setup/secret",
      expires_at: Math.floor(Date.now() / 1000) + 300,
    };
  };
  try {
    await expect(connectOnboarding(who(), p)).rejects.toMatchObject({
      status: 403,
    });
  } finally {
    await pool.query(
      "update public.profiles set verification_status='verified' where id=$1",
      [who().id],
    );
  }
});
it("accepts only verified connected sandbox envelopes, deduplicates receipts and never stores account PII", async () => {
  const { a, p } = await bind();
  const e = envelope(a.account_id);
  await send(e);
  await send(e);
  const q = await one(
    pool,
    "select * from private.connect_webhooks where id=$1",
    [e.id],
  );
  expect(JSON.stringify(q)).not.toMatch(/PRIVATE|payouts_enabled|individual/);
  expect(
    (await one(
      pool,
      "select generation from private.connect_accounts where id=$1",
      [a.id],
    ))!.generation,
  ).toBe("2");
  for (const patch of [
    { livemode: true },
    { account: undefined },
    { account: platformId },
    { data: { object: { id: "acct_wrong", object: "account" } } },
  ])
    await expect(send(envelope(p.accountId, patch))).rejects.toMatchObject({
      status: 400,
    });
  await expect(send({ ...e, created: e.created + 1 })).rejects.toMatchObject({
    status: 409,
  });
  await expect(
    receiveConnectEvent(Buffer.from("{}"), "invalid", secret, platformId),
  ).rejects.toMatchObject({ status: 400 });
  const raw = JSON.stringify(e);
  await expect(
    receiveConnectEvent(
      Buffer.from(raw),
      stripe.webhooks.generateTestHeaderString({
        payload: raw,
        secret,
        timestamp: 1,
      }),
      secret,
      platformId,
    ),
  ).rejects.toMatchObject({ status: 400 });
});
it("recovers callback-before-mapping and fetches current state instead of applying stale callback fields", async () => {
  const p = new Fake();
  const e = envelope(p.accountId);
  await send(e);
  const { a } = await bind(p);
  await pool.query(
    "update private.connect_webhooks set applied_at=null where id=$1",
    [e.id],
  );
  await applyConnectInvalidations(platformId);
  const generation = (await one(
    pool,
    "select generation from private.connect_accounts where id=$1",
    [a.id],
  ))!.generation;
  await applyConnectInvalidations(platformId);
  expect(
    (await one(
      pool,
      "select generation from private.connect_accounts where id=$1",
      [a.id],
    ))!.generation,
  ).toBe(generation);
  p.state = "ready";
  expect(
    await syncConnectAccount(await claimConnectSync(platformId, a.id), p),
  ).toBe(true);
  expect((await readConnectAccount(who())).account).toMatchObject({
    state: "ready",
    current: true,
  });
});
it("discards a fetch overtaken by a webhook and ignores expired sync leases", async () => {
  const { a, p } = await bind();
  p.state = "ready";
  const claim = await claimConnectSync(platformId, a.id);
  await send(envelope(p.accountId));
  expect(await syncConnectAccount(claim, p)).toBe(false);
  expect(
    (await one(pool, "select state from private.connect_accounts where id=$1", [
      a.id,
    ]))!.state,
  ).toBe("pending");
  const newer = await claimConnectSync(platformId, a.id);
  await pool.query(
    "update private.connect_accounts set sync_lease_until=now()-interval '1 second' where id=$1",
    [a.id],
  );
  expect(await syncConnectAccount(newer, p)).toBe(false);
  expect(
    await syncConnectAccount(await claimConnectSync(platformId, a.id), p),
  ).toBe(true);
});
it("rejects malformed or remapped accounts and never treats pending verification as ready", async () => {
  const { a, p } = await bind();
  p.state = "pending";
  expect(await refresh(a, p)).toBe(true);
  expect((await readConnectAccount(who())).account).toMatchObject({
    state: "pending",
    payouts_enabled: false,
    current: true,
  });
  p.retrieveAccount = async () => snapshot(a.id, "acct_wrong", "ready");
  await refresh(a, p);
  expect((await readConnectAccount(who())).account).toMatchObject({
    state: "pending",
    current: false,
    sync_error: "invalid_account",
  });
  expect(() =>
    connectSnapshot(
      { ...snapshot(a.id, a.account_id, "ready"), requirements: null },
      a.id,
      a.account_id,
    ),
  ).toThrow();
});
it("commits transitions with notifications atomically and suppresses stale email, API and Data API visibility", async () => {
  const { a, p } = await bind();
  p.state = "ready";
  await refresh(a, p);
  const e = await one(
    pool,
    "select * from private.outbox where resource_id in(select id from private.connect_transitions where connect_id=$1) and event_type='connect.ready'",
    [a.id],
  );
  const capture = await waitForNotificationCapture(e.id, who().id);
  expect(capture.delivery.href).toBe("/payout-settings");
  expect(capture.delivery.body).not.toMatch(/acct_|PRIVATE/);
  expect(await connectNoticeContext(pool, e, f.people.requester.id)).toBeNull();
  expect(
    await canReceive(pool, {
      ...capture.delivery,
      event_id: e.id,
      email: who().email,
      user_id: who().id,
    }),
  ).toBe(true);
  const pushDelivery = {
    ...capture.delivery,
    event_id: e.id,
    email: who().email,
    user_id: who().id,
  };
  expect(await canReceive(pool, pushDelivery, "push")).toBe(true);
  const direct = async () => {
    const r = await fetch(
      `${process.env.SUPABASE_URL}/rest/v1/notifications?id=eq.${capture.delivery.notification_id}&select=id`,
      {
        headers: {
          apikey: process.env.SUPABASE_ANON_KEY!,
          Authorization: `Bearer ${who().token}`,
        },
      },
    );
    expect(r.status).toBe(200);
    return r.json();
  };
  expect(await direct()).toHaveLength(1);
  await requestConnectRefresh(who());
  expect(await canReceive(pool, pushDelivery, "push")).toBe(false);
  expect(await direct()).toEqual([]);
  expect(
    await canReceive(pool, {
      ...capture.delivery,
      event_id: e.id,
      email: who().email,
      user_id: who().id,
    }),
  ).toBe(false);
  expect(
    await one(
      pool,
      `select n.id from public.notifications n where n.event_id=$1 and ${notificationVisibility}`,
      [e.id],
    ),
  ).toBeUndefined();
  await transaction(async (db) => {
    await db.query("select set_config('request.jwt.claim.sub',$1,true)", [
      who().id,
    ]);
    expect(
      (await one(db, "select public.can_read_notification($1) allowed", [
        capture.delivery.notification_id,
      ]))!.allowed,
    ).toBe(false);
  });
  p.state = "action_required";
  await syncConnectAccount(await claimConnectSync(platformId, a.id), p);
  const action = await one(
    pool,
    "select e.* from private.outbox e join private.connect_transitions t on t.id=e.resource_id where t.connect_id=$1 and e.event_type='connect.action_required'",
    [a.id],
  );
  expect(action.recipient_ids).toEqual([who().id]);
  await waitForNotificationCapture(action.id, who().id);
  await refresh(a, p);
  expect(
    (await one(
      pool,
      "select count(*)::int n from private.connect_transitions where connect_id=$1",
      [a.id],
    ))!.n,
  ).toBe(2);
});
it("rolls back state if notification persistence fails, then recovers the fenced retry", async () => {
  const { a, p } = await bind();
  p.state = "ready";
  await pool.query(
    "alter table private.outbox add constraint test_connect_failure check(event_type<>'connect.ready') not valid",
  );
  try {
    await expect(
      syncConnectAccount(await claimConnectSync(platformId, a.id), p),
    ).rejects.toMatchObject({ code: "23514" });
    expect(
      (await one(
        pool,
        "select state from private.connect_accounts where id=$1",
        [a.id],
      ))!.state,
    ).toBe("pending");
  } finally {
    await pool.query(
      "alter table private.outbox drop constraint test_connect_failure",
    );
  }
  await pool.query(
    "update private.connect_accounts set sync_lease_until=now()-interval '1 second' where id=$1",
    [a.id],
  );
  expect(
    await syncConnectAccount(await claimConnectSync(platformId, a.id), p),
  ).toBe(true);
});
it("restricts own account HTTP projection, records the closure hold and exports no provider identifiers or leases", async () => {
  const { a, p } = await bind();
  await refresh(a, p);
  for (const [person, status] of [
    [null, 401],
    [f.people.requester, 403],
    [who(), 200],
  ] as const) {
    const r = await fetch("http://127.0.0.1:4100/api/v1/payout-account", {
      headers: person ? { Authorization: `Bearer ${person.token}` } : {},
    });
    expect(r.status).toBe(status);
    if (status === 200)
      expect(JSON.stringify(await r.json())).not.toMatch(
        /acct_|token|lease|PRIVATE/,
      );
  }
  const holds = await deletionHolds(pool, who().id);
  expect(holds.counts.payout_account_review).toBe(1);
  const archive = await buildAccountExport(pool, who().id);
  expect(
    JSON.stringify(JSON.parse(archive.payload).sections.payout_account),
  ).not.toMatch(/acct_|token|PRIVATE/);
  expect(JSON.parse(archive.payload).sections.payout_account).toHaveLength(1);
  await expect(
    runtime.query(
      "update private.connect_accounts set account_id='acct_forged' where id=$1",
      [a.id],
    ),
  ).rejects.toMatchObject({ code: "23514" });
  await expect(
    runtime.query(
      "update private.connect_accounts set user_id=$2 where id=$1",
      [a.id, f.people.requester.id],
    ),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    runtime.query(
      "delete from private.connect_transitions where connect_id=$1",
      [a.id],
    ),
  ).rejects.toMatchObject({ code: "42501" });
  for (const role of ["anon", "authenticated"])
    expect(
      (await one(
        pool,
        "select has_table_privilege($1,'private.connect_accounts','SELECT') allowed",
        [role],
      ))!.allowed,
    ).toBe(false);
});
it("uses the sandbox Stripe SDK with stable creation key and fixed local callback URLs", async () => {
  vi.stubEnv("PAYMENT_PROVIDER", "stripe_test");
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_offline");
  vi.stubEnv("STRIPE_ACCOUNT_ID", platformId);
  const id = randomUUID(),
    accountId = "acct_sdk_synthetic";
  const calls: any[] = [];
  const sdk = new StripeConnectProvider(
    Stripe.createFetchHttpClient(async (input, init) => {
      const url = String(input),
        body = String(init?.body ?? "");
      calls.push({ url, body, headers: new Headers(init?.headers) });
      const value = url.endsWith("/v1/account")
        ? { id: platformId }
        : url.endsWith("/v1/account_links")
          ? {
              object: "account_link",
              url: "https://connect.stripe.com/setup/test-only",
              expires_at: Math.floor(Date.now() / 1000) + 300,
            }
          : snapshot(id, accountId, "ready");
      return new Response(JSON.stringify(value), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }),
  );
  await sdk.verifyPlatform();
  await sdk.createAccount(id);
  await sdk.retrieveAccount(accountId);
  await sdk.createLink(accountId);
  expect(calls).toHaveLength(4);
  expect(calls[1].headers.get("Idempotency-Key")).toBe(
    `pitchside:connect:${id}`,
  );
  expect(
    new URLSearchParams(calls[1].body).get(
      "capabilities[transfers][requested]",
    ),
  ).toBe("true");
  const link = new URLSearchParams(calls[3].body);
  expect(link.get("return_url")).toBe(
    "http://localhost:3008/payout-settings?return=1",
  );
  expect(link.get("refresh_url")).toBe(
    "http://localhost:3008/payout-settings?refresh=1",
  );
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_live_forbidden");
  expect(() => new StripeConnectProvider()).toThrow();
});

it("protects setup commands, rejects client-selected account data and shares a persistent account budget", async () => {
  const { a } = await bind();
  const post = async (person: any, path = "refresh", body: any = {}) =>
    fetch("http://127.0.0.1:4100/api/v1/payout-account/" + path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(person ? { Authorization: `Bearer ${person.token}` } : {}),
      },
      body: JSON.stringify(body),
    });
  expect((await post(null)).status).toBe(401);
  expect((await post(f.people.requester, "onboarding")).status).toBe(403);
  expect(
    (await post(who(), "refresh", { account_id: "acct_other" })).status,
  ).toBe(400);
  for (let i = 0; i < 10; i++)
    expect((await post(who(), i % 2 ? "REFRESH/" : "refresh")).status).toBe(
      200,
    );
  expect((await post(who(), "onboarding")).status).toBe(429);
  expect(
    (
      await fetch("http://127.0.0.1:4100/api/v1/payout-account", {
        headers: { Authorization: `Bearer ${who().token}` },
      })
    ).status,
  ).toBe(200);
  expect(
    (await one(
      pool,
      "select generation from private.connect_accounts where id=$1",
      [a.id],
    ))!.generation,
  ).toBe("11");
});

it("verifies the exact raw HTTP callback body through the mounted Connect webhook route", async () => {
  vi.stubEnv("STRIPE_CONNECT_WEBHOOK_SECRET", secret);
  vi.stubEnv("STRIPE_ACCOUNT_ID", platformId);
  const app = express();
  connectWebhookRoutes(app);
  app.use((e: any, _req: any, res: any, _next: any) =>
    res.status(e.status || 500).json({ error: "rejected" }),
  );
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  try {
    const port = (server.address() as any).port,
      e = envelope("acct_http_synthetic"),
      raw = JSON.stringify(e),
      signature = stripe.webhooks.generateTestHeaderString({
        payload: raw,
        secret,
      });
    const post = (body: string, sig = signature) =>
      fetch(`http://127.0.0.1:${port}/api/webhooks/stripe-connect`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "stripe-signature": sig,
        },
        body,
      });
    expect((await post(raw)).status).toBe(200);
    expect((await post(raw + " ")).status).toBe(400);
    expect((await post(raw)).status).toBe(200);
    expect(
      (await one(
        pool,
        "select count(*)::int n from private.connect_webhooks where id=$1",
        [e.id],
      ))!.n,
    ).toBe(1);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((e) => (e ? reject(e) : resolve())),
    );
  }
});
