import {
  beforeAll,
  beforeEach,
  afterAll,
  it,
  expect,
  vi,
  afterEach,
} from "vitest";
import { randomUUID } from "node:crypto";
import Stripe from "stripe";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import {
  prepareConnectAccount,
  requestConnectRefresh,
  claimConnectSync,
  syncConnectAccount,
} from "../apps/api/src/payments/connect-accounts.ts";
import { stableConnectDestinations } from "../apps/api/src/payments/connect-destinations.ts";
import { StripeConnectProvider } from "../apps/api/src/payments/connect-provider.ts";
import { receiveConnectEvent } from "../apps/api/src/payments/connect-webhook.ts";
import { connectNoticeContext } from "../apps/api/src/payments/connect-notifications.ts";
import { canReceive } from "../apps/api/src/events.ts";
import { notificationVisibility } from "../apps/api/src/operations-alerts.ts";
import { buildAccountExport } from "../apps/api/src/account-export.ts";
import {
  createRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import {
  DestinationProvider,
  destinationPlatform,
  clearDestinationRecords,
  cleanupDestinationFixture,
} from "./helpers/connect-destination-fixture.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";

let f: RefundFixture;
const resources: string[] = [],
  eventIds: string[] = [],
  runtime = runtimePool();
beforeAll(async () => {
  f = await createRefundFixture();
});
beforeEach(async () => {
  await clearDestinationRecords(f, resources);
});
afterEach(() => vi.unstubAllEnvs());
afterAll(async () => {
  if (f) await cleanupDestinationFixture(f, resources, eventIds);
  await runtime.end();
  await pool.end();
}, 30000);
const who = () => f.people.practitioner;
async function bind() {
  const p = new DestinationProvider();
  const a = await prepareConnectAccount(who(), p);
  return { a, p };
}
async function refresh(a: any, p: DestinationProvider) {
  await requestConnectRefresh(who());
  const c = await claimConnectSync(p.platformId, a.id);
  expect(c).toBeTruthy();
  return syncConnectAccount(c, p);
}
const history = (id: string) =>
  rows(
    pool,
    "select * from private.connect_destination_changes where connect_id=$1 order by revision",
    [id],
  );
const snapshot = (id: string) =>
  one(
    pool,
    "select * from private.connect_destination_snapshots where connect_id=$1",
    [id],
  );
async function changed() {
  const { a, p } = await bind();
  await refresh(a, p);
  p.banks = [p.bank()];
  expect(await refresh(a, p)).toBe(true);
  const receipt = (await history(a.id))[0];
  const e = await one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='payout.details_changed'",
    [receipt.id],
  );
  return { a, p, receipt, e };
}

it("establishes a silent baseline, detects later additions, defaults, removal and recurrence exactly once", async () => {
  const { a, p } = await bind();
  p.banks = [p.bank()];
  expect(await refresh(a, p)).toBe(true);
  expect(await history(a.id)).toEqual([]);
  expect((await snapshot(a.id)).revision).toBe(1);
  await refresh(a, p);
  expect(await history(a.id)).toEqual([]);
  p.banks = [p.bank(), p.bank("ba_second", { default_for_currency: false })];
  await refresh(a, p);
  p.banks.reverse();
  await refresh(a, p);
  expect(await history(a.id)).toHaveLength(1);
  p.banks = [
    p.bank("ba_second"),
    p.bank("ba_first", { default_for_currency: false }),
  ];
  await refresh(a, p);
  p.banks = [];
  await refresh(a, p);
  p.banks = [p.bank()];
  await refresh(a, p);
  expect((await history(a.id)).map((r) => r.revision)).toEqual([2, 3, 4, 5]);
  expect(
    await rows(
      pool,
      "select id from private.outbox where event_type='payout.details_changed' and resource_id in(select id from private.connect_destination_changes where connect_id=$1)",
      [a.id],
    ),
  ).toHaveLength(4);
  expect(
    JSON.stringify(await snapshot(a.id)) + JSON.stringify(await history(a.id)),
  ).not.toMatch(/PRIVATE_|ba_first|ba_second|9876/);
});

it("reads all pages of both destination types and ignores embedded or unrelated personal data", async () => {
  const p = new DestinationProvider();
  p.pageSize = 2;
  p.banks = [p.bank("ba_a"), p.bank("ba_b"), p.bank("ba_c")];
  p.cards = [
    {
      id: "card_a",
      object: "card",
      account: p.accountId,
      currency: "eur",
      exp_month: 3,
      exp_year: 2030,
      name: "PRIVATE_HOLDER",
    },
  ];
  const before = await stableConnectDestinations(p, p.accountId);
  expect(before.count).toBe(4);
  expect(p.calls).toHaveLength(6);
  p.banks[0].account_holder_name = "UNRELATED_PERSONAL_EDIT";
  expect(await stableConnectDestinations(p, p.accountId)).toEqual(before);
  p.cards[0].exp_year = 2031;
  expect((await stableConnectDestinations(p, p.accountId)).digest).not.toBe(
    before.digest,
  );
});

it.each([
  "duplicate",
  "foreign",
  "type",
  "empty_more",
  "too_many",
  "unstable",
  "outage",
])(
  "rejects %s destination reads without changing the baseline or sending a change notice",
  async (mode) => {
    const { a, p } = await bind();
    await refresh(a, p);
    const before = await snapshot(a.id);
    let calls = 0;
    p.listExternalAccounts = async (_id, object) => {
      calls++;
      if (mode === "outage") throw Error("PRIVATE_PROVIDER_ERROR");
      if (object === "card")
        return { object: "list", has_more: false, data: [] };
      return {
        object: "list",
        has_more: mode === "empty_more" || mode === "too_many",
        data:
          mode === "empty_more"
            ? []
            : mode === "duplicate"
              ? [p.bank(), p.bank()]
              : mode === "foreign"
                ? [p.bank("ba_a", { account: "acct_foreign" })]
                : mode === "type"
                  ? [{ id: "card_bad", object: "card" }]
                  : mode === "too_many"
                    ? [p.bank("ba_" + calls)]
                    : [p.bank(calls === 1 ? "ba_a" : "ba_b")],
      };
    };
    expect(await refresh(a, p)).toBe(false);
    expect(await snapshot(a.id)).toEqual(before);
    expect(await history(a.id)).toEqual([]);
    const failed = await one(
      pool,
      "select sync_error from private.connect_accounts where id=$1",
      [a.id],
    );
    expect(failed.sync_error).toBe(
      mode === "outage" ? "unavailable" : "invalid_account",
    );
  },
);

it("fences observations when generation, lease or practitioner authority changes during provider reads", async () => {
  const { a, p } = await bind();
  await refresh(a, p);
  p.banks = [p.bank()];
  const before = await snapshot(a.id),
    list = p.listExternalAccounts.bind(p);
  for (const mode of ["generation", "lease", "suspended"]) {
    let once = false;
    p.listExternalAccounts = async (id, type, after) => {
      if (!once) {
        once = true;
        if (mode === "generation") await requestConnectRefresh(who());
        else if (mode === "lease")
          await pool.query(
            "update private.connect_accounts set sync_lease_until=clock_timestamp()-interval '1 second' where id=$1",
            [a.id],
          );
        else
          await pool.query(
            "update public.profiles set verification_status='suspended' where id=$1",
            [who().id],
          );
      }
      return list(id, type, after);
    };
    try {
      expect(await refresh(a, p)).toBe(false);
      expect(await snapshot(a.id)).toEqual(before);
      expect(await history(a.id)).toEqual([]);
    } finally {
      await pool.query(
        "update public.profiles set verification_status='verified' where id=$1",
        [who().id],
      );
    }
  }
});

it("commits a concurrent replay of the same claimed observation only once", async () => {
  const { a, p } = await bind();
  await refresh(a, p);
  p.banks = [p.bank()];
  await requestConnectRefresh(who());
  const claim = await claimConnectSync(p.platformId, a.id);
  const results = await Promise.all([
    syncConnectAccount(claim, p),
    syncConnectAccount(claim, p),
  ]);
  expect(results.sort()).toEqual([false, true]);
  expect(await history(a.id)).toHaveLength(1);
});

it("rolls back snapshots and receipts when notification emission fails", async () => {
  const { a, p } = await bind();
  await refresh(a, p);
  p.banks = [p.bank()];
  const before = await snapshot(a.id);
  await pool.query(
    `alter table private.outbox add constraint qa_destination_rollback check(event_type<>'payout.details_changed' or not ('${who().id}'::uuid=any(recipient_ids))) not valid`,
  );
  try {
    await expect(refresh(a, p)).rejects.toHaveProperty("code", "23514");
    expect(await snapshot(a.id)).toEqual(before);
    expect(await history(a.id)).toEqual([]);
  } finally {
    await pool.query(
      "alter table private.outbox drop constraint qa_destination_rollback",
    );
  }
});

it("keeps destination storage private and requires the live claimed sync at the restricted SQL boundary", async () => {
  const { a, p } = await bind();
  await refresh(a, p);
  for (const table of [
    "connect_destination_snapshots",
    "connect_destination_changes",
  ]) {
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
    await expect(
      runtime.query("delete from private." + table),
    ).rejects.toHaveProperty("code", "42501");
    await expect(
      runtime.query("update private." + table + " set revision=revision+1"),
    ).rejects.toHaveProperty("code", "42501");
  }
  await expect(
    runtime.query("select private.record_connect_destinations($1,$2,1,$3,1)", [
      a.id,
      randomUUID(),
      "a".repeat(64),
    ]),
  ).rejects.toHaveProperty("code", "23514");
});

it("sends a generic owner-only security email and gates API, Data API, push and email after access changes", async () => {
  const { a, p, receipt, e } = await changed();
  const c = await waitForNotificationCapture(e.id, who().id);
  expect(c.delivery.href).toBe("/payout-settings");
  expect(c.delivery.body).toContain("did not make this change");
  expect(c.delivery.body).not.toMatch(/PRIVATE_|ba_first|acct_|9876/);
  expect(e.recipient_ids).toEqual([who().id]);
  expect(await connectNoticeContext(pool, e, f.people.admin.id)).toBeNull();
  const d = {
    ...c.delivery,
    event_id: e.id,
    user_id: who().id,
    email: who().email,
  };
  const direct = async () => {
    const r = await fetch(
      `${process.env.SUPABASE_URL}/rest/v1/notifications?id=eq.${c.delivery.notification_id}&select=id`,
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
  expect(await canReceive(pool, d, "push")).toBe(true);
  p.banks = [];
  await refresh(a, p);
  expect(await canReceive(pool, d)).toBe(true); // historical security receipt, not a claim of today's bank details
  const exported = await buildAccountExport(pool, who().id);
  const json = JSON.parse(exported.payload);
  expect(json.sections.payout_destination_changes[0]).toEqual({
    id: receipt.id,
    revision: 2,
    created_at: expect.any(String),
  });
  expect(JSON.stringify(json.sections.payout_destination_changes)).not.toMatch(
    /digest|PRIVATE|ba_first/,
  );
  expect(
    JSON.parse((await buildAccountExport(pool, f.people.requester.id)).payload)
      .sections.payout_destination_changes,
  ).toEqual([]);
  await pool.query(
    "update public.profiles set verification_status='suspended' where id=$1",
    [who().id],
  );
  try {
    expect(await canReceive(pool, d)).toBe(false);
    expect(await canReceive(pool, d, "push")).toBe(false);
    expect(await direct()).toEqual([]);
    expect(
      await rows(
        pool,
        `select n.id from public.notifications n where n.id=$1 and ${notificationVisibility}`,
        [c.delivery.notification_id],
      ),
    ).toEqual([]);
  } finally {
    await pool.query(
      "update public.profiles set verification_status='verified' where id=$1",
      [who().id],
    );
  }
}, 30000);

it("uses signed external-account callbacks only to invalidate; replays deduplicate and payload state never creates notices", async () => {
  const { a, p } = await bind();
  await refresh(a, p);
  const verifier = new Stripe("sk_test_signature_only"),
    secret = "whsec_destination_local";
  for (const type of [
    "account.external_account.created",
    "account.external_account.updated",
    "account.external_account.deleted",
  ]) {
    const id = "evt_dest_" + randomUUID().replaceAll("-", "");
    eventIds.push(id);
    const envelope = {
      id,
      type,
      object: "event",
      account: p.accountId,
      livemode: false,
      created: Math.floor(Date.now() / 1000),
      data: { object: p.bank() },
    };
    const send = async (raw: any) => {
      const payload = JSON.stringify(raw);
      return receiveConnectEvent(
        Buffer.from(payload),
        verifier.webhooks.generateTestHeaderString({ payload, secret }),
        secret,
        destinationPlatform,
      );
    };
    const before = await one(
      pool,
      "select generation from private.connect_accounts where id=$1",
      [a.id],
    );
    await send(envelope);
    await send(envelope);
    expect(
      Number(
        (
          await one(
            pool,
            "select generation from private.connect_accounts where id=$1",
            [a.id],
          )
        ).generation,
      ),
    ).toBe(Number(before.generation) + 1);
    expect(await history(a.id)).toEqual([]);
    await expect(
      send({ ...envelope, data: { object: p.bank("ba_conflicting") } }),
    ).rejects.toHaveProperty("status", 409);
    await expect(send({ ...envelope, livemode: true })).rejects.toHaveProperty(
      "status",
      400,
    );
  }
});

it("uses authenticated account-scoped GET pagination in the real Stripe SDK adapter", async () => {
  vi.stubEnv("PAYMENT_PROVIDER", "stripe_test");
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_offline");
  vi.stubEnv("STRIPE_ACCOUNT_ID", destinationPlatform);
  const calls: any[] = [];
  const sdk = new StripeConnectProvider(
    Stripe.createFetchHttpClient(async (input, init) => {
      calls.push({
        url: String(input),
        method: init?.method,
        headers: new Headers(init?.headers),
      });
      return new Response(
        JSON.stringify({ object: "list", has_more: false, data: [] }),
      );
    }),
  );
  await sdk.listExternalAccounts(
    "acct_destination",
    "bank_account",
    "ba_cursor",
  );
  await sdk.listExternalAccounts("acct_destination", "card");
  expect(calls).toHaveLength(2);
  expect(
    calls.every((c) => c.method === "GET" && !c.headers.has("Stripe-Account")),
  ).toBe(true);
  const url = new URL(calls[0].url);
  expect(url.pathname).toBe("/v1/accounts/acct_destination/external_accounts");
  expect(url.searchParams.get("limit")).toBe("100");
  expect(url.searchParams.get("starting_after")).toBe("ba_cursor");
  expect(url.searchParams.get("object")).toBe("bank_account");
});
