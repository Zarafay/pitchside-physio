import { beforeAll, beforeEach, afterAll, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import Stripe from "stripe";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pool, one, rows } from "../apps/api/src/db.ts";
import {
  claimBankPayoutScan,
  scanBankPayoutPage,
} from "../apps/api/src/payments/bank-payout-discovery.ts";
import {
  claimBankPayout,
  syncBankPayout,
} from "../apps/api/src/payments/bank-payouts.ts";
import { retryBankPayoutScan } from "../apps/api/src/payments/bank-payout-routes.ts";
import {
  StripeBankPayoutProvider,
  type BankPayoutDiscoveryProvider,
} from "../apps/api/src/payments/bank-payout-provider.ts";
import { monitorBankPayoutChecks } from "../apps/api/src/payments/bank-payout-health.ts";
import { readAdminQueue } from "../apps/api/src/admin-queues.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
const runtime = runtimePool(),
  platform = "acct_discovery_test";
let f: RefundFixture, a: any, s: any;
const resources: string[] = [];
const actor = () => ({
  ...f.people.admin,
  mfa_verified: true,
  auth_session_id: JSON.parse(
    Buffer.from(f.people.admin.token.split(".")[1], "base64url").toString(),
  ).session_id,
});
const item = (n: number) => ({
  id: `po_discovery_${n}`,
  object: "payout",
  livemode: false,
  created: 1796000000 - n,
  metadata: { private: "PRIVATE_BANK_DATA" },
  destination: "PRIVATE_BANK_DATA",
});
const page = (items: any[] = [], more = false) => ({
  object: "list",
  data: items,
  has_more: more,
});
function provider(result: unknown = page()): BankPayoutDiscoveryProvider {
  return {
    platformId: platform,
    async verifyPlatform() {},
    async verifyAccount(id, acc) {
      expect(id).toBe(a.id);
      expect(acc).toBe(a.account_id);
    },
    async listPayouts(acc, w) {
      expect(acc).toBe(a.account_id);
      expect(w.cutoff).toBeGreaterThan(1796000000);
      return result;
    },
    async retrievePayout(acc, id) {
      expect(acc).toBe(a.account_id);
      return {
        id,
        object: "payout",
        livemode: false,
        amount: 16000,
        currency: "eur",
        created: 1796000000,
        arrival_date: 1797000000,
        status: "paid",
        method: "standard",
        type: "bank_account",
        automatic: true,
      };
    },
  };
}
async function clear() {
  if (!a) return;
  const owned = await rows(
    pool,
    "select id from private.bank_payouts where connect_id=$1 union select id from private.bank_payout_scans where connect_id=$1",
    [a.id],
  );
  resources.push(a.id, ...owned.map((x) => x.id));
  const notices = await rows(
    pool,
    "select t.id from private.bank_payout_transitions t join private.bank_payouts b on b.id=t.payout_id where b.connect_id=$1",
    [a.id],
  );
  resources.push(...notices.map((x) => x.id));
  const incidents = await rows(
    pool,
    "delete from private.operational_incidents where component='bank_payout' and split_part(source_key,':',3)=any($1::text[]) returning id",
    [owned.map((x) => x.id)],
  );
  resources.push(...incidents.map((x) => x.id));
  await pool.query(
    "delete from private.bank_payout_transitions where payout_id in(select id from private.bank_payouts where connect_id=$1)",
    [a.id],
  );
  await pool.query("delete from private.bank_payouts where connect_id=$1", [
    a.id,
  ]);
  await pool.query(
    "delete from private.bank_payout_scan_pages where scan_id in(select id from private.bank_payout_scans where connect_id=$1)",
    [a.id],
  );
  await pool.query(
    "delete from private.bank_payout_scans where connect_id=$1",
    [a.id],
  );
  await pool.query("delete from private.connect_accounts where id=$1", [a.id]);
  a = null;
}
async function due() {
  await pool.query(
    "update private.bank_payout_scans set next_attempt_at=now() where id=$1",
    [s.id],
  );
}
async function claim() {
  await due();
  const c = await claimBankPayoutScan(platform, s.id);
  expect(c).toBeTruthy();
  return c;
}
const state = () =>
  one(pool, "select * from private.bank_payout_scans where id=$1", [s.id]);
beforeAll(async () => {
  f = await createRefundFixture();
});
beforeEach(async () => {
  await clear();
  a = await one(
    pool,
    "insert into private.connect_accounts(user_id,platform_id,account_id,create_started_at) values($1,$2,$3,now()) returning *",
    [
      f.people.practitioner.id,
      platform,
      "acct_discovery_" + randomUUID().replaceAll("-", ""),
    ],
  );
  s = await one(
    pool,
    "insert into private.bank_payout_scans(connect_id) values($1) returning *",
    [a.id],
  );
});
afterAll(async () => {
  await clear();
  if (f) await cleanupRefundFixture(f, { resources });
  await runtime.end();
  await pool.end();
}, 30000);

it("discovers missed payouts across resumable pages and verifies current status before notifying", async () => {
  const first = await claim();
  expect(
    await scanBankPayoutPage(first, provider(page([item(1), item(2)], true))),
  ).toBe(true);
  expect(
    await rows(
      pool,
      "select status from private.bank_payouts where connect_id=$1",
      [a.id],
    ),
  ).toEqual([{ status: null }, { status: null }]);
  expect(
    await rows(
      pool,
      "select id from private.bank_payout_transitions where payout_id in(select id from private.bank_payouts where connect_id=$1)",
      [a.id],
    ),
  ).toEqual([]);
  const next = await claim();
  expect(next.cursor).toBe(item(2).id);
  expect(next.cutoff).toBe(first.cutoff);
  expect(await scanBankPayoutPage(next, provider(page([item(3)])))).toBe(true);
  expect(await state()).toMatchObject({
    pages: 2,
    discovered: 3,
    in_progress: false,
  });
  const b = await one(
    pool,
    "select id from private.bank_payouts where connect_id=$1 order by id limit 1",
    [a.id],
  );
  expect(
    await syncBankPayout(await claimBankPayout(platform, b.id), provider()),
  ).toBe(true);
  const event = await one(
    pool,
    "select e.* from private.outbox e join private.bank_payout_transitions t on t.id=e.resource_id where t.payout_id=$1",
    [b.id],
  );
  expect(
    (await waitForNotificationCapture(event.id, f.people.practitioner.id))
      .delivery,
  ).toBeTruthy();
  expect(
    await scanBankPayoutPage(
      await claim(),
      provider(page([item(1), item(2), item(3)])),
    ),
  ).toBe(true);
  expect((await state()).discovered).toBe(0);
  expect(
    await rows(
      pool,
      "select id from private.bank_payouts where connect_id=$1",
      [a.id],
    ),
  ).toHaveLength(3);
  const receipts = await rows(
    pool,
    "select * from private.bank_payout_scan_pages where scan_id=$1",
    [s.id],
  );
  expect(JSON.stringify(receipts)).not.toContain("PRIVATE_BANK_DATA");
});
it("accepts an empty account without fabricating payouts", async () => {
  expect(await scanBankPayoutPage(await claim(), provider())).toBe(true);
  expect(await state()).toMatchObject({
    pages: 1,
    discovered: 0,
    in_progress: false,
  });
  expect((await state()).last_completed_at).toBeTruthy();
  expect(await claimBankPayoutScan(platform, s.id)).toBeNull();
});
it("rejects live, unordered, duplicated, out-of-window and empty continuation pages without advancing", async () => {
  const bad = [
    page([{ ...item(1), livemode: true }]),
    page([item(2), item(1)]),
    page([item(1), item(1)]),
    page([{ ...item(1), created: 253402300799 }]),
    page([], true),
  ];
  for (const p of bad) {
    expect(await scanBankPayoutPage(await claim(), provider(p))).toBe(false);
    expect(await state()).toMatchObject({
      pages: 0,
      cursor: null,
      error_code: "invalid_page",
    });
  }
  expect(
    await rows(
      pool,
      "select id from private.bank_payouts where connect_id=$1",
      [a.id],
    ),
  ).toEqual([]);
});
it("fences expired responses and cannot claim the same account concurrently", async () => {
  const old = await claim();
  expect(await claimBankPayoutScan(platform, s.id)).toBeNull();
  await pool.query(
    "update private.bank_payout_scans set lease_until=now()-interval '1 second' where id=$1",
    [s.id],
  );
  const newer = await claim();
  expect(await scanBankPayoutPage(old, provider(page([item(1)])))).toBe(false);
  expect(await scanBankPayoutPage(newer, provider(page([item(2)])))).toBe(true);
  expect(
    (
      await rows(
        pool,
        "select provider_id from private.bank_payouts where connect_id=$1",
        [a.id],
      )
    ).map((x) => x.provider_id),
  ).toEqual([item(2).id]);
});
it("rolls back identity inserts and checkpoint advancement if the page receipt fails", async () => {
  await pool.query(
    "alter table private.bank_payout_scan_pages add constraint test_discovery_atomic check(item_count=0) not valid",
  );
  try {
    expect(
      await scanBankPayoutPage(await claim(), provider(page([item(1)]))),
    ).toBe(false);
    expect(
      await rows(
        pool,
        "select id from private.bank_payouts where connect_id=$1",
        [a.id],
      ),
    ).toEqual([]);
    expect((await state()).pages).toBe(0);
  } finally {
    await pool.query(
      "alter table private.bank_payout_scan_pages drop constraint test_discovery_atomic",
    );
  }
  expect(
    await scanBankPayoutPage(await claim(), provider(page([item(1)]))),
  ).toBe(true);
});
it("holds six failures, alerts admins, requires current MFA/revision for restart and recovers only after a provider read", async () => {
  const p = provider();
  p.listPayouts = async () => {
    throw Error("PRIVATE_PROVIDER_ERROR");
  };
  for (let i = 0; i < 6; i++)
    expect(await scanBankPayoutPage(await claim(), p)).toBe(false);
  expect(await claimBankPayoutScan(platform, s.id)).toBeNull();
  const incident = await one(
    pool,
    "select * from private.operational_incidents where source_key=$1",
    ["bank-payout:scan:" + s.id],
  );
  expect(incident.status).toBe("open");
  const e = await one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='ops.provider_outage'",
    [incident.id],
  );
  const capture = await waitForNotificationCapture(e.id, f.people.admin.id);
  expect(capture.delivery.body).not.toContain(a.account_id);
  const input = { expected_revision: String((await state()).revision) };
  for (const who of ["requester", "practitioner", "password"]) {
    const r = await fetch(
      `http://127.0.0.1:4100/api/v1/admin/bank-payout-scans/${s.id}/retry`,
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + f.people[who].token,
          "content-type": "application/json",
        },
        body: JSON.stringify(input),
      },
    );
    expect(r.status).toBe(403);
  }
  await retryBankPayoutScan(s.id, actor(), input);
  await expect(retryBankPayoutScan(s.id, actor(), input)).rejects.toMatchObject(
    { status: 409 },
  );
  expect(
    (
      await one(
        pool,
        "select status from private.operational_incidents where id=$1",
        [incident.id],
      )
    ).status,
  ).toBe("open");
  expect(await scanBankPayoutPage(await claim(), provider())).toBe(true);
  expect(
    (
      await one(
        pool,
        "select status from private.operational_incidents where id=$1",
        [incident.id],
      )
    ).status,
  ).toBe("recovered");
});
it("discovers expired final status leases as incidents without equating worker success with payout success", async () => {
  const b = await one(
    pool,
    "insert into private.bank_payouts(connect_id,provider_id,sync_attempts,sync_lease_until) values($1,'po_final_status',6,now()-interval '1 second') returning *",
    [a.id],
  );
  await monitorBankPayoutChecks();
  expect(
    await one(
      pool,
      "select status from private.operational_incidents where source_key=$1",
      ["bank-payout:status:" + b.id],
    ),
  ).toMatchObject({ status: "open" });
});
it("keeps discovery checkpoints and immutable page receipts private while projecting a safe admin queue", async () => {
  await scanBankPayoutPage(await claim(), provider(page([item(1)])));
  for (const table of ["bank_payout_scans", "bank_payout_scan_pages"]) {
    expect(
      (
        await one(
          pool,
          "select has_table_privilege('authenticated',$1,'SELECT') allowed",
          ["private." + table],
        )
      ).allowed,
    ).toBe(false);
    await expect(
      runtime.query(`delete from private.${table}`),
    ).rejects.toMatchObject({ code: "42501" });
  }
  await expect(
    runtime.query(
      "update private.bank_payout_scans set connect_id=$2 where id=$1",
      [s.id, a.id],
    ),
  ).rejects.toMatchObject({ code: "42501" });
  const q = await readAdminQueue("bank_payout_scans", { filter: "all" });
  const row = q.items.find((x: any) => x.id === s.id);
  expect(row).toBeTruthy();
  expect(JSON.stringify(row)).not.toMatch(/acct_|po_|cursor|connect_id/);
});
it("caps repeated administrator restarts without claiming a completed scan", async () => {
  const p = provider();
  p.listPayouts = async () => {
    throw Error("Unavailable");
  };
  for (let cycle = 0; cycle <= 3; cycle++) {
    for (let i = 0; i < 6; i++) await scanBankPayoutPage(await claim(), p);
    const row = await state();
    expect(row.retry_count).toBe(cycle);
    const input = { expected_revision: String(row.revision) };
    if (cycle < 3) await retryBankPayoutScan(s.id, actor(), input);
    else
      await expect(
        retryBankPayoutScan(s.id, actor(), input),
      ).rejects.toMatchObject({ status: 409 });
  }
  expect((await state()).last_completed_at).toBeNull();
});
it("rejects a cyclic provider cursor even when payout creation timestamps are equal", async () => {
  const same = (n: number) => ({ ...item(n), created: 1796000000 });
  expect(
    await scanBankPayoutPage(await claim(), provider(page([same(1)], true))),
  ).toBe(true);
  expect(
    await scanBankPayoutPage(await claim(), provider(page([same(2)], true))),
  ).toBe(true);
  expect(
    await scanBankPayoutPage(await claim(), provider(page([same(1)], true))),
  ).toBe(false);
  expect(await state()).toMatchObject({
    pages: 2,
    cursor: same(2).id,
    error_code: "invalid_page",
  });
});
it("commits discovery identity and page receipt through the real restricted runtime login", async () => {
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
      "tests/helpers/bank-payout-discovery-child.ts",
      platform,
      s.id,
      a.account_id,
    ],
    { env },
  );
  expect(stdout).toContain("restricted discovery committed");
  expect(await state()).toMatchObject({
    pages: 1,
    discovered: 1,
    in_progress: false,
  });
});
it("uses the real Stripe SDK with connected-account GET, fixed upper boundary and cursor", async () => {
  vi.stubEnv("PAYMENT_PROVIDER", "stripe_test");
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_offline");
  vi.stubEnv("STRIPE_ACCOUNT_ID", platform);
  try {
    const calls: any[] = [];
    const p = new StripeBankPayoutProvider(
      Stripe.createFetchHttpClient(async (input, init) => {
        calls.push({
          url: String(input),
          method: init?.method,
          account: new Headers(init?.headers).get("stripe-account"),
        });
        return new Response(JSON.stringify(page()), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    await p.listPayouts(a.account_id, {
      cutoff: 1796000000,
      cursor: "po_cursor",
    });
    const call = calls[0],
      url = new URL(call.url);
    expect(call.method).toBe("GET");
    expect(call.account).toBe(a.account_id);
    expect(url.searchParams.get("created[lte]")).toBe("1796000000");
    expect(url.searchParams.get("starting_after")).toBe("po_cursor");
    expect(url.searchParams.get("limit")).toBe("50");
  } finally {
    vi.unstubAllEnvs();
  }
});
