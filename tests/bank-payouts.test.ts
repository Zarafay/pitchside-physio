import {
  enrollFinanceRequester,
  setRequesterFinance,
  removeRequesterStaffFixture,
  assertFinanceNoticeAccess,
} from "./helpers/delegated-finance-fixture.ts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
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
import { pool, one, rows } from "../apps/api/src/db.ts";
import { receiveConnectEvent } from "../apps/api/src/payments/connect-webhook.ts";
import { applyBankPayoutHints } from "../apps/api/src/payments/bank-payout-events.ts";
import {
  claimBankPayout,
  syncBankPayout,
} from "../apps/api/src/payments/bank-payouts.ts";
import {
  bankPayoutSnapshot,
  StripeBankPayoutProvider,
  type BankPayoutProvider,
} from "../apps/api/src/payments/bank-payout-provider.ts";
import {
  readOwnBankPayouts,
  retryBankPayout,
} from "../apps/api/src/payments/bank-payout-routes.ts";
import {
  bankPayoutAmount,
  bankPayoutDirection,
  bankPayoutLabel,
  bankPayoutArrivalLabel,
} from "../packages/contracts/src/use-bank-payouts.ts";
import { readAdminQueue } from "../apps/api/src/admin-queues.ts";
import { buildAccountExport } from "../apps/api/src/account-export.ts";
import { canReceive } from "../apps/api/src/events.ts";
import { notificationVisibility } from "../apps/api/src/operations-alerts.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
const runtime = runtimePool(),
  stripe = new Stripe("sk_test_signatures_only"),
  platform = "acct_bank_test_platform",
  secret = "whsec_bank_test";
let f: RefundFixture, a: any, b: any, account: string, payout: string;
const resources: string[] = [],
  eventIds: string[] = [];
const actor = () => ({
  ...f.people.admin,
  mfa_verified: true,
  auth_session_id: JSON.parse(
    Buffer.from(f.people.admin.token.split(".")[1], "base64url").toString(),
  ).session_id,
});
async function clear() {
  if (!f) return;
  const incidents = await rows(
    pool,
    "delete from private.operational_incidents where component='bank_payout' and source_key in(select 'bank-payout:status:'||b.id::text from private.bank_payouts b join private.connect_accounts a on a.id=b.connect_id where a.user_id=$1) returning id",
    [f.people.practitioner.id],
  );
  resources.push(...incidents.map((x) => x.id));
  resources.push(
    ...(
      await rows(
        pool,
        "select t.id from private.bank_payout_transitions t join private.bank_payouts b on b.id=t.payout_id join private.connect_accounts a on a.id=b.connect_id where a.user_id=$1",
        [f.people.practitioner.id],
      )
    ).map((x) => x.id),
  );
  await pool.query(
    "delete from private.bank_payout_transitions where payout_id in(select b.id from private.bank_payouts b join private.connect_accounts a on a.id=b.connect_id where a.user_id=$1)",
    [f.people.practitioner.id],
  );
  await pool.query(
    "delete from private.bank_payouts where connect_id in(select id from private.connect_accounts where user_id=$1)",
    [f.people.practitioner.id],
  );
  await pool.query("delete from private.connect_accounts where user_id=$1", [
    f.people.practitioner.id,
  ]);
}
async function bind() {
  a = await one(
    pool,
    "insert into private.connect_accounts(user_id,platform_id,account_id,create_started_at) values($1,$2,$3,now()) returning *",
    [f.people.practitioner.id, platform, account],
  );
  resources.push(a.id);
  return a;
}
function event(type = "payout.created", patch: any = {}) {
  const id = "evt_bank_" + randomUUID().replaceAll("-", "");
  eventIds.push(id);
  return {
    id,
    type,
    account,
    created: Math.floor(Date.now() / 1000),
    livemode: false,
    data: {
      object: {
        id: payout,
        object: "payout",
        livemode: false,
        status: "pending",
        destination: "PRIVATE_BANK",
        metadata: { private: "DO_NOT_STORE" },
      },
    },
    ...patch,
  };
}
async function send(e: any, p = platform) {
  const payload = JSON.stringify(e);
  return receiveConnectEvent(
    Buffer.from(payload),
    stripe.webhooks.generateTestHeaderString({ payload, secret }),
    secret,
    p,
  );
}
function snapshot(status = "pending", patch: any = {}) {
  return {
    id: payout,
    object: "payout",
    livemode: false,
    amount: 16000,
    currency: "eur",
    created: 1796000000,
    arrival_date: 1797000000,
    status,
    method: "standard",
    type: "bank_account",
    automatic: true,
    destination: "PRIVATE_BANK",
    failure_message: "PRIVATE_MESSAGE",
    metadata: { private: "DO_NOT_STORE" },
    ...patch,
  };
}
function provider(state: any = snapshot()): BankPayoutProvider {
  return {
    platformId: platform,
    async verifyPlatform() {},
    async verifyAccount(id, acc) {
      expect(id).toBe(a.id);
      expect(acc).toBe(account);
    },
    async retrievePayout(acc, id) {
      expect(acc).toBe(account);
      expect(id).toBe(payout);
      return state;
    },
  };
}
async function prepare() {
  await bind();
  await send(event());
  b = await one(
    pool,
    "select * from private.bank_payouts where connect_id=$1",
    [a.id],
  );
  resources.push(b.id);
  return b;
}
const read = () =>
  one(pool, "select * from private.bank_payouts where id=$1", [b.id]);
async function sync(p = provider()) {
  const c = await claimBankPayout(platform, b.id);
  expect(c).toBeTruthy();
  return syncBankPayout(c, p);
}
async function http(path: string, who = "practitioner", body?: any) {
  return fetch("http://127.0.0.1:4100/api" + path, {
    method: body ? "POST" : "GET",
    headers: {
      authorization: "Bearer " + f.people[who].token,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}
beforeAll(async () => {
  f = await createRefundFixture();
});
beforeEach(async () => {
  await clear();
  account = "acct_bank_" + randomUUID().replaceAll("-", "");
  payout = "po_bank_" + randomUUID().replaceAll("-", "");
});
afterEach(() => vi.unstubAllEnvs());
afterAll(async () => {
  await clear();
  await pool.query(
    "delete from private.bank_payout_events where id=any($1::text[])",
    [eventIds],
  );
  if (f) {
    await removeRequesterStaffFixture(f, resources);
    await cleanupRefundFixture(f, { resources });
  }
  await runtime.end();
  await pool.end();
}, 30000);

it("validates signature, connected sandbox envelope and payout identity without retaining private fields", async () => {
  await bind();
  const e = event();
  await expect(
    receiveConnectEvent(
      Buffer.from(JSON.stringify(e)),
      "bad",
      secret,
      platform,
    ),
  ).rejects.toMatchObject({ status: 400 });
  for (const change of [
    { livemode: true },
    { account: platform },
    { account: undefined },
    { data: { object: { id: "po_bad", object: "payout", livemode: true } } },
  ])
    await expect(send({ ...e, ...change })).rejects.toMatchObject({
      status: 400,
    });
  await send(e);
  await send(e);
  expect(
    await rows(pool, "select * from private.bank_payout_events where id=$1", [
      e.id,
    ]),
  ).toHaveLength(1);
  const stored = JSON.stringify(
    await one(pool, "select * from private.bank_payout_events where id=$1", [
      e.id,
    ]),
  );
  expect(stored).not.toMatch(/PRIVATE|DO_NOT_STORE|destination/);
  await expect(
    send({
      ...e,
      data: { object: { id: "po_changed", object: "payout", livemode: false } },
    }),
  ).rejects.toMatchObject({ status: 409 });
});
it("recovers an event received before the immutable account mapping exists", async () => {
  const e = event();
  await send(e);
  expect(
    (
      await one(
        pool,
        "select applied_at from private.bank_payout_events where id=$1",
        [e.id],
      )
    ).applied_at,
  ).toBeNull();
  await bind();
  expect(await applyBankPayoutHints(platform)).toBe(1);
  expect(await applyBankPayoutHints(platform)).toBe(0);
  b = await one(
    pool,
    "select * from private.bank_payouts where connect_id=$1",
    [a.id],
  );
  resources.push(b.id);
  expect(b.status).toBeNull();
  expect(await sync()).toBe(true);
});
it("observes pending, transit, paid, later failed and canceled without changing any booking ledger", async () => {
  await prepare();
  const before = (
    await one(pool, "select count(*)::int n from public.payments")
  ).n;
  for (const [i, status] of [
    "pending",
    "in_transit",
    "paid",
    "failed",
    "canceled",
  ].entries()) {
    if (i) await send(event("payout.updated"));
    expect(await sync(provider(snapshot(status)))).toBe(true);
    expect((await read()).status).toBe(status);
  }
  const transitions = await rows(
    pool,
    "select status from private.bank_payout_transitions where payout_id=$1 order by revision",
    [b.id],
  );
  expect(transitions.map((x) => x.status)).toEqual([
    "pending",
    "in_transit",
    "paid",
    "failed",
    "canceled",
  ]);
  expect(
    (await one(pool, "select count(*)::int n from public.payments")).n,
  ).toBe(before);
});
it("deduplicates concurrent hints and reads current provider state after a stale callback", async () => {
  await prepare();
  await sync(provider(snapshot("paid")));
  const before = await read(),
    e = event("payout.created");
  await Promise.all([send(e), send(e)]);
  expect(BigInt((await read()).generation)).toBe(
    BigInt(before.generation) + 1n,
  );
  await sync(provider(snapshot("paid")));
  expect((await read()).revision).toBe(before.revision);
  expect(await claimBankPayout(platform, b.id)).toBeNull();
});
it("fences a response overtaken by a new event and a response whose lease expired", async () => {
  await prepare();
  const c = await claimBankPayout(platform, b.id);
  await send(event("payout.failed"));
  expect(await syncBankPayout(c, provider(snapshot("paid")))).toBe(false);
  expect((await read()).status).toBeNull();
  await sync(provider(snapshot("failed")));
  await send(event());
  const c2 = await claimBankPayout(platform, b.id);
  await pool.query(
    "update private.bank_payouts set sync_lease_until=now()-interval '1 second' where id=$1",
    [b.id],
  );
  expect(await syncBankPayout(c2, provider())).toBe(false);
  expect((await read()).status).toBe("failed");
});
it("rejects changed immutable payout evidence and mismatched provider account reads", async () => {
  await prepare();
  await sync();
  for (const patch of [
    { amount: 16001 },
    { amount: -16000 },
    { currency: "usd" },
    { created: 1796000001 },
    { id: "po_wrong" },
    { livemode: true },
    { method: "instant" },
  ]) {
    await send(event());
    expect(await sync(provider(snapshot("paid", patch)))).toBe(false);
    expect((await read()).status).toBe("pending");
    expect((await read()).sync_error).toBe("invalid_payout");
  }
  await send(event());
  const p = provider();
  p.verifyAccount = async () => {
    throw Object.assign(Error("wrong binding"), { status: 409 });
  };
  expect(await sync(p)).toBe(false);
});
it("holds exhausted bounded retries and permits only current MFA admin recovery", async () => {
  await prepare();
  const p = provider();
  p.retrievePayout = async () => {
    throw Error("PRIVATE_PROVIDER_FAILURE");
  };
  for (let i = 0; i < 6; i++) {
    if (i)
      await pool.query(
        "update private.bank_payouts set next_sync_at=now() where id=$1",
        [b.id],
      );
    await sync(p);
  }
  expect(await claimBankPayout(platform, b.id)).toBeNull();
  let state = await read();
  expect(state.sync_error).toBe("unavailable");
  const input = {
    expected_revision: state.revision,
    expected_generation: String(state.generation),
  };
  for (const who of ["requester", "practitioner", "password"])
    expect(
      (await http(`/v1/admin/bank-payouts/${b.id}/retry`, who, input)).status,
    ).toBe(403);
  expect(
    (await http(`/v1/admin/bank-payouts/${b.id}/retry`, "admin", input)).status,
  ).toBe(200);
  await expect(retryBankPayout(b.id, actor(), input)).rejects.toMatchObject({
    status: 409,
  });
  state = await read();
  expect(state.retry_count).toBe(1);
  expect(state.sync_attempts).toBe(0);
  await sync();
  expect((await read()).retry_count).toBe(0);
});
it("caps administrator status refresh recovery at three exhausted cycles", async () => {
  await prepare();
  const p = provider();
  p.retrievePayout = async () => {
    throw Error("Provider unavailable");
  };
  for (let cycle = 0; cycle <= 3; cycle++) {
    for (let attempt = 0; attempt < 6; attempt++) {
      await pool.query(
        "update private.bank_payouts set next_sync_at=now() where id=$1",
        [b.id],
      );
      expect(await sync(p)).toBe(false);
    }
    expect(await claimBankPayout(platform, b.id)).toBeNull();
    const state = await read();
    expect(state.retry_count).toBe(cycle);
    const input = {
      expected_revision: state.revision,
      expected_generation: String(state.generation),
    };
    if (cycle < 3) await retryBankPayout(b.id, actor(), input);
    else
      await expect(retryBankPayout(b.id, actor(), input)).rejects.toMatchObject(
        { status: 409 },
      );
  }
  expect((await read()).status).toBeNull();
  expect(
    await rows(
      pool,
      "select id from private.bank_payout_transitions where payout_id=$1",
      [b.id],
    ),
  ).toEqual([]);
});
it("rolls back the observed status, transition and audit when notification persistence fails", async () => {
  await prepare();
  await pool.query(
    "alter table private.outbox add constraint test_bank_atomic check(resource_type<>'bank_payout_transition') not valid",
  );
  try {
    await expect(sync()).rejects.toThrow();
    expect((await read()).status).toBeNull();
    expect(
      await rows(
        pool,
        "select id from private.bank_payout_transitions where payout_id=$1",
        [b.id],
      ),
    ).toEqual([]);
  } finally {
    await pool.query(
      "alter table private.outbox drop constraint test_bank_atomic",
    );
  }
  await pool.query(
    "update private.bank_payouts set sync_lease_until=now()-interval '1 second',next_sync_at=now() where id=$1",
    [b.id],
  );
  expect(await sync()).toBe(true);
});
it("denies browser access and runtime rebinding or deletion while retaining the correct safe export", async () => {
  await prepare();
  await sync();
  await expect(
    runtime.query(
      "update private.bank_payouts set provider_id='po_forged' where id=$1",
      [b.id],
    ),
  ).rejects.toThrow(/permission/);
  await expect(
    runtime.query(
      "update private.bank_payouts set amount=amount+1 where id=$1",
      [b.id],
    ),
  ).rejects.toThrow(/immutable/);
  await expect(
    runtime.query("delete from private.bank_payouts where id=$1", [b.id]),
  ).rejects.toThrow(/permission/);
  for (const table of [
    "bank_payouts",
    "bank_payout_events",
    "bank_payout_transitions",
  ])
    for (const role of ["anon", "authenticated"])
      expect(
        (
          await one(
            pool,
            "select has_table_privilege($1,$2,'SELECT') allowed",
            [role, "private." + table],
          )
        ).allowed,
      ).toBe(false);
  const own = JSON.parse(
      (await buildAccountExport(pool, f.people.practitioner.id)).payload,
    ),
    other = JSON.parse(
      (await buildAccountExport(pool, f.people.requester.id)).payload,
    );
  expect(own.sections.bank_payouts).toHaveLength(1);
  expect(own.sections.bank_payout_history).toHaveLength(1);
  expect(other.sections.bank_payouts).toEqual([]);
  expect(JSON.stringify(own)).not.toContain(payout);
  expect(JSON.stringify(own)).not.toContain(account);
});
it("protects own HTTP history and scopes stable pagination and administrator views", async () => {
  await prepare();
  await sync();
  const other = await http("/v1/bank-payouts", "requester");
  expect(other.status).toBe(403);
  const own = await http("/v1/bank-payouts");
  expect(own.status).toBe(200);
  const j = await own.json();
  expect(j.items).toHaveLength(1);
  expect(JSON.stringify(j)).not.toMatch(/acct_bank|po_bank|connect_id|user_id/);
  await pool.query(
    "insert into private.bank_payouts(connect_id,provider_id,created_at) select $1,'po_pagination_'||i,now() from generate_series(1,51) i",
    [a.id],
  );
  resources.push(
    ...(
      await rows(
        pool,
        "select id from private.bank_payouts where connect_id=$1",
        [a.id],
      )
    ).map((x) => x.id),
  );
  const first = await readOwnBankPayouts(f.people.practitioner, {}),
    next = await readOwnBankPayouts(f.people.practitioner, {
      after: first.next_cursor,
    });
  expect(first.items).toHaveLength(25);
  expect(next.items).toHaveLength(25);
  expect(new Set([...first.items, ...next.items].map((x) => x.id)).size).toBe(
    50,
  );
  expect(
    (await readAdminQueue("bank_payouts", { filter: "all" })).total,
  ).toBeGreaterThanOrEqual(52);
  expect((await http("/v1/admin/queues/bank_payouts", "password")).status).toBe(
    403,
  );
  expect((await http("/v1/admin/queues/bank_payouts", "admin")).status).toBe(
    200,
  );
});
it("captures exact failure recipients and invalidates stale paid notices across every delivery guard", async () => {
  await prepare();
  await sync(provider(snapshot("paid")));
  const paid = await one(
    pool,
    "select e.* from private.outbox e join private.bank_payout_transitions t on t.id=e.resource_id where t.payout_id=$1 and e.event_type='payout.paid'",
    [b.id],
  );
  const cap = await waitForNotificationCapture(
    paid.id,
    f.people.practitioner.id,
  );
  expect(cap).toBeTruthy();
  const browserNotice = async (id: string, who = "practitioner") => {
    const response = await fetch(
      `${process.env.SUPABASE_URL}/rest/v1/notifications?event_id=eq.${id}&select=id`,
      {
        headers: {
          apikey: process.env.SUPABASE_ANON_KEY!,
          authorization: `Bearer ${f.people[who].token}`,
        },
      },
    );
    expect(response.status).toBe(200);
    return response.json();
  };
  expect(await browserNotice(paid.id)).toHaveLength(1);
  expect(await browserNotice(paid.id, "requester")).toEqual([]);
  await send(event("payout.failed"));
  expect(await browserNotice(paid.id)).toEqual([]);
  expect(
    (
      await one(
        runtime,
        "select private.can_read_bank_payout_notice($1,$2) allowed",
        [paid.id, f.people.practitioner.id],
      )
    ).allowed,
  ).toBe(false);
  await sync(provider(snapshot("failed")));
  const failed = await one(
    pool,
    "select e.* from private.outbox e join private.bank_payout_transitions t on t.id=e.resource_id where t.payout_id=$1 and e.event_type='payout.failed'",
    [b.id],
  );
  expect(failed.recipient_ids).toContain(f.people.practitioner.id);
  expect(failed.recipient_ids).toContain(f.people.admin.id);
  expect(failed.recipient_ids).not.toContain(f.people.requester.id);
  await waitForNotificationCapture(failed.id, f.people.practitioner.id);
  await waitForNotificationCapture(failed.id, f.people.admin.id);
  expect(await browserNotice(failed.id)).toHaveLength(1);
  expect(await browserNotice(failed.id, "admin")).toHaveLength(1);
  try {
    await pool.query(
      "update public.profiles set verification_status='suspended' where id=$1",
      [f.people.practitioner.id],
    );
    await pool.query("update public.profiles set is_admin=false where id=$1", [
      f.people.admin.id,
    ]);
    expect(await browserNotice(failed.id)).toEqual([]);
    expect(await browserNotice(failed.id, "admin")).toEqual([]);
    expect((await http("/v1/bank-payouts")).status).toBe(403);
  } finally {
    await pool.query(
      "update public.profiles set verification_status=$2 where id=$1",
      [f.people.practitioner.id, f.people.practitioner.verification_status],
    );
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      f.people.admin.id,
    ]);
  }
  const d = await one(
    pool,
    "select d.*,n.event_id from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=$1 and n.user_id=$2 and d.channel='email'",
    [paid.id, f.people.practitioner.id],
  );
  expect(await canReceive(pool, d, "email")).toBe(false);
  expect(await canReceive(pool, d, "push")).toBe(false);
  expect(
    await rows(
      pool,
      `select n.id from public.notifications n where n.event_id=$1 and ${notificationVisibility}`,
      [paid.id],
    ),
  ).toEqual([]);
  const api = await http("/v1/notifications");
  expect(JSON.stringify(await api.json())).not.toContain(paid.id);
});
it("emits an arrival update and suppresses its predecessor without repeating unchanged state", async () => {
  await prepare();
  await sync();
  await send(event("payout.updated"));
  await sync(provider(snapshot("pending", { arrival_date: 1797100000 })));
  expect(
    (
      await rows(
        pool,
        "select e.event_type from private.outbox e join private.bank_payout_transitions t on t.id=e.resource_id where t.payout_id=$1 order by t.revision",
        [b.id],
      )
    ).map((x) => x.event_type),
  ).toEqual(["payout.pending", "payout.updated"]);
  const before = (await read()).revision;
  await send(event());
  await sync(provider(snapshot("pending", { arrival_date: 1797100000 })));
  expect((await read()).revision).toBe(before);
});
it("uses connected-account-scoped GET requests in the real Stripe SDK without moving money", async () => {
  await prepare();
  vi.stubEnv("PAYMENT_PROVIDER", "stripe_test");
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_offline_only");
  vi.stubEnv("STRIPE_ACCOUNT_ID", platform);
  const calls: { url: string; method: string; account: string | null }[] = [];
  const p = new StripeBankPayoutProvider(
    Stripe.createFetchHttpClient(async (input, init) => {
      const url = String(input),
        h = new Headers(init?.headers);
      calls.push({
        url,
        method: init?.method ?? "",
        account: h.get("stripe-account"),
      });
      const body = url.endsWith("/v1/account")
        ? { id: platform }
        : url.includes("/v1/accounts/")
          ? {
              id: account,
              object: "account",
              type: "express",
              country: "IE",
              metadata: { pitchside_connect_id: a.id },
              details_submitted: true,
              payouts_enabled: true,
              capabilities: { transfers: "active" },
              requirements: {
                currently_due: [],
                past_due: [],
                pending_verification: [],
                disabled_reason: null,
              },
            }
          : snapshot();
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }),
  );
  expect(await sync(p)).toBe(true);
  expect(calls).toHaveLength(3);
  expect(calls.every((x) => x.method === "GET")).toBe(true);
  expect(calls[2].account).toBe(account);
  expect(calls[2].url).toContain("/v1/payouts/" + payout);
});

it.each([16000, -8500])(
  "executes signed amount %i with the real restricted runtime login",
  async (amount) => {
    await prepare();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PITCHSIDE_DB_CONTEXT: "runtime",
    };
    delete env.DATABASE_URL;
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--import",
        "tsx",
        "tests/helpers/bank-payout-child.ts",
        a.id,
        account,
        payout,
        b.id,
        platform,
        String(amount),
      ],
      { env },
    );
    expect(stdout).toContain("restricted payout observation committed");
    expect((await read()).amount).toBe(amount);
    expect((await read()).status).toBe("paid");
  },
);

it("accepts signed provider integers and rejects zero, fractions and overflow", () => {
  for (const amount of [-2147483648, -8500, 1, 2147483647])
    expect(
      bankPayoutSnapshot(snapshot("paid", { amount }), payout).amount,
    ).toBe(amount);
  for (const amount of [0, -0, -2147483649, 2147483648, -1.5, NaN, Infinity])
    expect(() =>
      bankPayoutSnapshot(snapshot("paid", { amount }), payout),
    ).toThrow();
});
it("reconciles negative bank debits and captures direction-correct notifications without changing booking money", async () => {
  await prepare();
  const ledger = await rows(pool, "select * from public.payments order by id");
  const stages = [
    ["pending", 1797000000, "Bank debit pending"],
    ["in_transit", 1797000000, "Bank debit in progress"],
    ["paid", 1797000000, "Provider reports bank debit completed"],
    ["paid", 1797100000, "Bank debit date updated"],
    ["failed", 1797100000, "Bank debit failed"],
    ["canceled", 1797100000, "Bank debit canceled"],
  ] as const;
  let previous: any;
  for (const [status, arrival_date, title] of stages) {
    if (previous) {
      await send(event("payout.updated"));
      expect(
        (
          await one(
            runtime,
            "select private.can_read_bank_payout_notice($1,$2) allowed",
            [previous.id, f.people.practitioner.id],
          )
        ).allowed,
      ).toBe(false);
    }
    expect(
      await sync(provider(snapshot(status, { amount: -8500, arrival_date }))),
    ).toBe(true);
    const state = await read();
    expect(state.amount).toBe(-8500);
    expect(state.status).toBe(status);
    const e = await one(
      pool,
      "select e.* from private.outbox e join private.bank_payout_transitions t on t.id=e.resource_id where t.payout_id=$1 order by t.revision desc limit 1",
      [b.id],
    );
    expect(e.recipient_ids).not.toContain(f.people.requester.id);
    const cap = await waitForNotificationCapture(
      e.id,
      f.people.practitioner.id,
    );
    const email = await fetch(
      "http://127.0.0.1:55424/api/v1/message/" + cap.captureId,
    ).then((r) => r.json());
    expect(email.Subject).toBe(title);
    expect(email.Text).toMatch(/bank debit|debit from your bank/i);
    expect(email.Text).not.toMatch(
      /PRIVATE_|DO_NOT_STORE|replacement payout|payout is on its way/,
    );
    expect(
      (
        await one(
          pool,
          "select title from public.notifications where event_id=$1 and user_id=$2",
          [e.id, f.people.practitioner.id],
        )
      ).title,
    ).toBe(title);
    if (status === "failed") {
      const admin = await waitForNotificationCapture(e.id, f.people.admin.id);
      expect(admin.delivery.href).toBe("/admin?tab=bank_payouts");
      const adminMail = await fetch(
        "http://127.0.0.1:55424/api/v1/message/" + admin.captureId,
      ).then((r) => r.json());
      expect(adminMail.Subject).toBe("Bank debit failed");
      expect(adminMail.Text).toContain("the practitioner's provider balance");
      expect(adminMail.Text).not.toContain("your provider balance");
    }
    previous = e;
  }
  const response = await http("/v1/bank-payouts");
  expect(response.status).toBe(200);
  const view = (await response.json()).items[0];
  expect(view.amount).toBe(-8500);
  expect(bankPayoutAmount(view)).toBe("-€85.00");
  expect(bankPayoutDirection(view)).toBe("Bank debit · from your bank account");
  expect(bankPayoutDirection(view, true)).toBe(
    "Bank debit · from practitioner's bank account",
  );
  expect(bankPayoutLabel({ ...view, status: "paid" })).toBe(
    "Provider reports debit completed",
  );
  expect(bankPayoutArrivalLabel(view)).toBe("Provider debit date");
  const own = JSON.parse(
    (await buildAccountExport(pool, f.people.practitioner.id)).payload,
  );
  expect(own.sections.bank_payouts[0].amount).toBe(-8500);
  expect(JSON.stringify(own)).not.toMatch(/PRIVATE_|DO_NOT_STORE/);
  expect(await rows(pool, "select * from public.payments order by id")).toEqual(
    ledger,
  );
  await expect(
    runtime.query("update private.bank_payouts set amount=8500 where id=$1", [
      b.id,
    ]),
  ).rejects.toThrow(/immutable/);
  await send(event());
  expect(await sync(provider(snapshot("paid", { amount: 8500 })))).toBe(false);
  expect((await read()).amount).toBe(-8500);
});

it("lets delegated finance recover a bank status check and revokes its failure notice without removing owner access", async () => {
  const passwordToken = await enrollFinanceRequester(f);
  await setRequesterFinance(f, true);
  await prepare();
  const unavailable = provider();
  unavailable.retrievePayout = async () => {
    throw Error("Synthetic provider unavailable");
  };
  for (let attempt = 0; attempt < 6; attempt++) {
    await pool.query(
      "update private.bank_payouts set next_sync_at=now() where id=$1",
      [b.id],
    );
    await sync(unavailable);
  }
  const exhausted = await read();
  const input = {
    expected_revision: exhausted.revision,
    expected_generation: String(exhausted.generation),
  };
  const url = `/v1/admin/bank-payouts/${b.id}/retry`;
  const password = await fetch("http://127.0.0.1:4100/api" + url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${passwordToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(input),
  });
  expect(password.status).toBe(403);
  const retried = await http(url, "requester", input);
  expect(retried.status, await retried.text()).toBe(200);
  expect(await read()).toMatchObject({ retry_count: 1, sync_attempts: 0 });
  await sync(provider(snapshot("failed")));
  const failed = await one(
    pool,
    "select e.* from private.outbox e join private.bank_payout_transitions t on t.id=e.resource_id where t.payout_id=$1 and e.event_type='payout.failed'",
    [b.id],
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
  expect(staff.delivery.href).toBe("/finance?tab=bank_payouts");
  expect(owner.delivery.href).toBe("/payout-settings");
  expect(staff.delivery.body).not.toMatch(/PRIVATE|acct_|po_/);
  await assertFinanceNoticeAccess(f, failed.id, staff.delivery, true);
  await setRequesterFinance(f, false);
  await assertFinanceNoticeAccess(f, failed.id, staff.delivery, false);
  expect((await http(url, "requester", input)).status).toBe(403);
  const own = await http("/v1/bank-payouts");
  expect(own.status).toBe(200);
  expect(JSON.stringify(await own.json())).toContain(b.id);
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
}, 45000);
