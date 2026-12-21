import {
  enrollFinanceRequester,
  setRequesterFinance,
  removeRequesterStaffFixture,
} from "./helpers/delegated-finance-fixture.ts";
import { beforeAll, beforeEach, afterAll, it, expect } from "vitest";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { randomUUID } from "node:crypto";
import { pool, one, rows } from "../apps/api/src/db.ts";
import {
  connectOperation,
  connectOperationHistory,
} from "../apps/api/src/payments/connect-operations.ts";
import { readAdminQueue } from "../apps/api/src/admin-queues.ts";
import {
  claimConnectSync,
  syncConnectAccount,
} from "../apps/api/src/payments/connect-accounts.ts";
import { type ConnectProvider } from "../apps/api/src/payments/connect-provider.ts";
import { buildAccountExport } from "../apps/api/src/account-export.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
let f: RefundFixture, a: any;
const resources: string[] = [],
  bulk: string[] = [],
  runtime = runtimePool();
const platformId = "acct_ops_synthetic_platform";
const actor = () => ({
  ...f.people.admin,
  mfa_verified: true,
  auth_session_id: JSON.parse(
    Buffer.from(f.people.admin.token.split(".")[1], "base64url").toString(),
  ).session_id,
});
const read = () =>
  one(pool, "select * from private.connect_accounts where id=$1", [a.id]);
class Provider implements ConnectProvider {
  platformId = platformId;
  calls = 0;
  async verifyPlatform() {}
  async createAccount(): Promise<unknown> {
    throw new Error("must never create");
  }
  async createLink(): Promise<any> {
    throw new Error("must never issue hosted links");
  }
  async listExternalAccounts() {
    return { object: "list", has_more: false, data: [] };
  }
  async retrieveAccount(id: string) {
    this.calls++;
    return {
      id,
      object: "account",
      country: "IE",
      type: "express",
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
      individual: { email: "PRIVATE_BANK_DATA" },
    };
  }
}
function command(action = "reconcile", row = a) {
  return {
    request_id: randomUUID(),
    action,
    expected_revision: row.ops_revision,
    reason:
      action === "reconcile"
        ? "provider_dashboard_review"
        : "transient_provider_failure",
    ...(action === "reconcile"
      ? { candidate_id: `acct_ops_${randomUUID().replaceAll("-", "")}` }
      : {}),
  };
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
  await waitForSharedIPBudget();
  f = await createRefundFixture();
}, 120_000);
beforeEach(async () => {
  await pool.query("delete from private.connect_operations where actor_id=$1", [
    f.people.admin.id,
  ]);
  await pool.query(
    "delete from private.connect_destination_changes where connect_id in(select id from private.connect_accounts where user_id=$1)",
    [f.people.practitioner.id],
  );
  await pool.query(
    "delete from private.connect_destination_snapshots where connect_id in(select id from private.connect_accounts where user_id=$1)",
    [f.people.practitioner.id],
  );
  await pool.query("delete from private.connect_accounts where user_id=$1", [
    f.people.practitioner.id,
  ]);
  a = await one(
    pool,
    "insert into private.connect_accounts(user_id,platform_id,create_started_at,create_error) values($1,$2,now()-interval '2 days','review_required') returning *",
    [f.people.practitioner.id, platformId],
  );
  resources.push(a.id);
});
afterAll(async () => {
  if (f) {
    await pool.query(
      "delete from private.connect_operations where connect_id=any($1::uuid[])",
      [resources],
    );
    await pool.query(
      "delete from private.connect_accounts where id=any($1::uuid[])",
      [resources],
    );
    await pool.query("delete from public.profiles where id=any($1::uuid[])", [
      bulk,
    ]);
    await pool.query("delete from auth.users where id=any($1::uuid[])", [bulk]);
    await removeRequesterStaffFixture(f, resources);
    await cleanupRefundFixture(f, { resources });
  }
  await runtime.end();
  await pool.end();
}, 30000);
it("reconciles the original setup using exact provider evidence without approving payouts", async () => {
  const p = new Provider(),
    v = command();
  expect(await connectOperation(a.id, actor(), v, p)).toMatchObject({
    outcome: "linked",
    replayed: false,
  });
  const saved = await read();
  expect(saved).toMatchObject({
    account_id: v.candidate_id,
    state: "pending",
    payouts_enabled: false,
    synced_generation: "0",
    generation: "2",
    create_error: null,
  });
  expect(saved.create_started_at).toEqual(a.create_started_at);
  expect(saved.ops_revision).toBe(a.ops_revision + 1);
  const receipt = await one(
    pool,
    "select * from private.connect_operations where request_id=$1",
    [v.request_id],
  );
  expect(JSON.stringify(receipt)).not.toMatch(/acct_|PRIVATE_BANK_DATA/);
  expect(await connectOperation(a.id, actor(), v, p)).toMatchObject({
    replayed: true,
  });
  expect(p.calls).toBe(1);
  await expect(
    connectOperation(a.id, actor(), { ...v, candidate_id: "acct_changed" }, p),
  ).rejects.toMatchObject({ status: 409 });
});
it("rejects a mismatched platform, original setup metadata, provider ID, country, type or malformed response", async () => {
  const v = command();
  for (const patch of [
    { metadata: { pitchside_connect_id: randomUUID() } },
    { id: "acct_wrong" },
    { country: "US" },
    { type: "standard" },
    { requirements: null },
  ]) {
    const p = new Provider(),
      retrieve = p.retrieveAccount.bind(p);
    p.retrieveAccount = async (id) =>
      ({ ...(await retrieve(id)), ...patch }) as any;
    await expect(connectOperation(a.id, actor(), v, p)).rejects.toMatchObject({
      status: 409,
    });
  }
  const wrong = new Provider();
  wrong.platformId = "acct_other_platform";
  await expect(connectOperation(a.id, actor(), v, wrong)).rejects.toMatchObject(
    { status: 409 },
  );
  const failed = new Provider();
  failed.verifyPlatform = async () => {
    throw new Error("PRIVATE_PROVIDER_DETAIL");
  };
  await expect(connectOperation(a.id, actor(), v, failed)).rejects.toThrow(
    "Provider evidence could not verify",
  );
  expect((await read()).account_id).toBeNull();
  expect(
    await rows(
      pool,
      "select * from private.connect_operations where connect_id=$1",
      [a.id],
    ),
  ).toHaveLength(0);
});
it("checks authority before lookup and rechecks it after the provider read", async () => {
  const p = new Provider(),
    v = command();
  await expect(
    connectOperation(a.id, { ...actor(), mfa_verified: false }, v, p),
  ).rejects.toMatchObject({ status: 403 });
  expect(p.calls).toBe(0);
  const retrieve = p.retrieveAccount.bind(p);
  p.retrieveAccount = async (id) => {
    await pool.query("update public.profiles set is_admin=false where id=$1", [
      actor().id,
    ]);
    return retrieve(id);
  };
  try {
    await expect(connectOperation(a.id, actor(), v, p)).rejects.toMatchObject({
      status: 403,
    });
  } finally {
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      actor().id,
    ]);
  }
  expect((await read()).account_id).toBeNull();
});
it("rejects active leases and stale revisions before lookup, and rejects a revision race after lookup", async () => {
  const p = new Provider();
  await pool.query(
    "update private.connect_accounts set create_lease_until=now()+interval '1 minute' where id=$1",
    [a.id],
  );
  await expect(
    connectOperation(a.id, actor(), command("reconcile", await read()), p),
  ).rejects.toMatchObject({ status: 409 });
  expect(p.calls).toBe(0);
  await pool.query(
    "update private.connect_accounts set create_lease_until=null where id=$1",
    [a.id],
  );
  await expect(
    connectOperation(a.id, actor(), command(), p),
  ).rejects.toMatchObject({ status: 409 });
  expect(p.calls).toBe(0);
  const retrieve = p.retrieveAccount.bind(p);
  p.retrieveAccount = async (id) => {
    await pool.query(
      "update private.connect_accounts set create_error='unconfirmed' where id=$1",
      [a.id],
    );
    return retrieve(id);
  };
  await expect(
    connectOperation(a.id, actor(), command("reconcile", await read()), p),
  ).rejects.toMatchObject({ status: 409 });
  expect((await read()).account_id).toBeNull();
});
it("serializes duplicate commands and preserves a suspended subject's mapping without enabling their worker", async () => {
  await pool.query(
    "update public.profiles set verification_status='suspended' where id=$1",
    [f.people.practitioner.id],
  );
  try {
    const p = new Provider(),
      v = command();
    const results = await Promise.all([
      connectOperation(a.id, actor(), v, p),
      connectOperation(a.id, actor(), v, p),
    ]);
    expect(results.filter((r) => r.replayed)).toHaveLength(1);
    expect(await claimConnectSync(platformId, a.id)).toBeNull();
    expect((await read()).state).toBe("pending");
  } finally {
    await pool.query(
      "update public.profiles set verification_status='verified' where id=$1",
      [f.people.practitioner.id],
    );
  }
});
it("does not permit relinking or linking a platform account", async () => {
  const p = new Provider(),
    v = command();
  await expect(
    connectOperation(a.id, actor(), { ...v, candidate_id: platformId }, p),
  ).rejects.toMatchObject({ status: 409 });
  await connectOperation(a.id, actor(), v, p);
  await expect(
    connectOperation(a.id, actor(), command("reconcile", await read()), p),
  ).rejects.toMatchObject({ status: 409 });
});
it("atomically rolls back account binding when durable receipt insertion fails", async () => {
  await pool.query(
    "alter table private.connect_operations add constraint qa_connect_receipt_failure check(false) not valid",
  );
  try {
    await expect(
      connectOperation(a.id, actor(), command(), new Provider()),
    ).rejects.toMatchObject({ code: "23514" });
    expect((await read()).account_id).toBeNull();
    expect(
      (
        await one(
          pool,
          "select count(*)::int n from private.audit where resource_id=$1 and event='connect.account_reviewed'",
          [a.id],
        )
      ).n,
    ).toBe(0);
  } finally {
    await pool.query(
      "alter table private.connect_operations drop constraint qa_connect_receipt_failure",
    );
  }
});
it("retries only failed unleased refreshes, enforces a lifetime limit and invalidates old readiness", async () => {
  await pool.query(
    "update private.connect_accounts set account_id=$2,state='ready',payouts_enabled=true,synced_generation=generation,checked_at=now(),sync_error='unavailable',sync_attempts=6 where id=$1",
    [a.id, "acct_retry_synthetic"],
  );
  for (let n = 1; n <= 3; n++) {
    const v = command("retry", await read());
    const r = await api(`/admin/connect-accounts/${a.id}`, f.people.admin, v);
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect((await read()).ops_retry_count).toBe(n);
    expect(
      (await api(`/admin/connect-accounts/${a.id}`, f.people.admin, v)).data
        .replayed,
    ).toBe(true);
    await expect(
      connectOperation(a.id, actor(), command("retry", await read())),
    ).rejects.toMatchObject({ status: 409 });
    const q = await readAdminQueue("connect_accounts", {
      q: a.id,
      filter: "all",
    });
    expect(q.items[0].current).toBe(false);
    await pool.query(
      "update private.connect_accounts set sync_error='unavailable',sync_attempts=6 where id=$1",
      [a.id],
    );
  }
  await expect(
    connectOperation(a.id, actor(), command("retry", await read())),
  ).rejects.toMatchObject({ status: 409 });
});
it("keeps an in-flight sync fenced and accepts a fresh worker result only after a queued retry", async () => {
  await pool.query(
    "update private.connect_accounts set account_id='acct_sync_synthetic',sync_error='unavailable' where id=$1",
    [a.id],
  );
  const claim = await claimConnectSync(platformId, a.id);
  await expect(
    connectOperation(a.id, actor(), command("retry", await read())),
  ).rejects.toMatchObject({ status: 409 });
  await pool.query(
    "update private.connect_accounts set sync_lease_until=now()-interval '1 second' where id=$1",
    [a.id],
  );
  await connectOperation(a.id, actor(), command("retry", await read()));
  expect(await syncConnectAccount(claim, new Provider())).toBe(false);
  // A pending snapshot produces no ready notification in this focused recovery test.
  const p = new Provider(),
    retrieve = p.retrieveAccount.bind(p);
  p.retrieveAccount = async (id) => ({
    ...(await retrieve(id)),
    payouts_enabled: false,
  });
  expect(
    await syncConnectAccount(await claimConnectSync(platformId, a.id), p),
  ).toBe(true);
  expect((await read()).synced_generation).toBe((await read()).generation);
});
it("guards mounted routes before parsing and returns safe account/history/export projections", async () => {
  for (const person of [
    null,
    f.people.password,
    f.people.requester,
    f.people.practitioner,
  ]) {
    const expected = person ? 403 : 401;
    expect(
      (await api("/admin/connect-accounts/not-an-id", person, { bad: true }))
        .status,
    ).toBe(expected);
    expect(
      (await api("/admin/connect-accounts/not-an-id/history", person)).status,
    ).toBe(expected);
    expect((await api("/admin/queues/connect_accounts", person)).status).toBe(
      expected,
    );
  }
  expect(
    (
      await api(`/admin/connect-accounts/${a.id}`, f.people.admin, {
        ...command(),
        payouts_enabled: true,
      })
    ).status,
  ).toBe(400);
  await connectOperation(a.id, actor(), command(), new Provider());
  const q = await api(`/admin/queues/connect_accounts?q=${a.id}&filter=all`);
  const h = await api(`/admin/connect-accounts/${a.id}/history`);
  expect(q.status).toBe(200);
  expect(h.status).toBe(200);
  expect(h.data.items).toHaveLength(1);
  expect(JSON.stringify([q.data, h.data])).not.toMatch(
    /acct_|request_hash|actor_id|token|PRIVATE/,
  );
  for (const uid of [actor().id, f.people.practitioner.id]) {
    const e = JSON.parse((await buildAccountExport(pool, uid)).payload).sections
      .payout_account_reviews;
    expect(e).toHaveLength(1);
    expect(JSON.stringify(e)).not.toMatch(
      /acct_|request_hash|actor_id|PRIVATE/,
    );
  }
  expect(
    JSON.parse((await buildAccountExport(pool, f.people.requester.id)).payload)
      .sections.payout_account_reviews,
  ).toEqual([]);
});
it("denies runtime receipt edits/deletes and revision overrides, with no browser table grants", async () => {
  await connectOperation(a.id, actor(), command(), new Provider());
  for (const sql of [
    "delete from private.connect_operations where connect_id=$1",
    "update private.connect_operations set outcome='retried' where connect_id=$1",
    "update private.connect_accounts set ops_revision=1 where id=$1",
  ])
    await expect(runtime.query(sql, [a.id])).rejects.toMatchObject({
      code: "42501",
    });
  for (const role of ["anon", "authenticated"])
    expect(
      (
        await one(
          pool,
          "select has_table_privilege($1,'private.connect_operations','SELECT') allowed",
          [role],
        )
      ).allowed,
    ).toBe(false);
});
it("paginates more than100 accounts and histories without leaking provider IDs", async () => {
  const ids = Array.from({ length: 111 }, () => randomUUID());
  bulk.push(...ids);
  await pool.query(
    "insert into auth.users(id,email) select id,'connect-pagination-'||id::text||'@example.test' from unnest($1::uuid[]) id",
    [ids],
  );
  await pool.query(
    "insert into public.profiles(id,email,full_name,is_practitioner) select id,email,$2,true from auth.users where id=any($1::uuid[])",
    [ids, `Connect pagination ${f.tag}`],
  );
  const inserted = await rows(
    pool,
    "insert into private.connect_accounts(user_id,platform_id,create_started_at,create_error) select id,$2,now()-interval '2 days','review_required' from public.profiles where id=any($1::uuid[]) returning id",
    [ids, platformId],
  );
  resources.push(...inserted.map((x) => x.id));
  const seen = new Set<string>();
  let after: string | undefined;
  do {
    const page = await readAdminQueue("connect_accounts", {
      q: `Connect pagination ${f.tag}`,
      ...(after ? { after } : {}),
    });
    expect(page.total).toBe(111);
    for (const x of page.items) {
      expect(seen.has(x.id)).toBe(false);
      seen.add(x.id);
    }
    after = page.next_cursor ?? undefined;
  } while (after);
  expect(seen.size).toBe(111);
  await pool.query(
    "insert into private.connect_operations(request_id,connect_id,actor_id,request_hash,action,reason,outcome) select gen_random_uuid(),$1,$2,repeat('a',64),'retry','configuration_corrected','retried' from generate_series(1,111)",
    [a.id, actor().id],
  );
  const first = await connectOperationHistory(a.id, actor(), {});
  const next = await connectOperationHistory(a.id, actor(), {
    after: first.next_cursor,
  });
  expect(first.total).toBe(111);
  expect(next.items.length).toBeGreaterThan(0);
  expect(first.items.some((x) => next.items.some((y) => x.id === y.id))).toBe(
    false,
  );
  const previous = await connectOperationHistory(a.id, actor(), {
    before: next.previous_cursor,
  });
  expect(previous.items.map((x) => x.id)).toEqual(first.items.map((x) => x.id));
});

it("rechecks the live MFA factor after provider lookup", async () => {
  const p = new Provider(),
    retrieve = p.retrieveAccount.bind(p);
  p.retrieveAccount = async (id) => {
    await pool.query(
      "update auth.mfa_factors set status='unverified' where user_id=$1",
      [actor().id],
    );
    return retrieve(id);
  };
  try {
    await expect(
      connectOperation(a.id, actor(), command(), p),
    ).rejects.toMatchObject({ status: 403 });
  } finally {
    await pool.query(
      "update auth.mfa_factors set status='verified' where user_id=$1",
      [actor().id],
    );
  }
  expect((await read()).account_id).toBeNull();
});

it("allows delegated finance recovery and rejects reconciliation if its grant changes during the provider read", async () => {
  const passwordToken = await enrollFinanceRequester(f);
  await setRequesterFinance(f, true);
  const financeActor = () => ({
    ...f.people.requester,
    mfa_verified: true,
    staff_permissions: ["finance"] as "finance"[],
    auth_session_id: JSON.parse(
      Buffer.from(
        f.people.requester.token.split(".")[1],
        "base64url",
      ).toString(),
    ).session_id,
  });
  const p = new Provider();
  const retrieve = p.retrieveAccount.bind(p);
  p.retrieveAccount = async (id) => {
    await setRequesterFinance(f, false);
    return retrieve(id);
  };
  await expect(
    connectOperation(a.id, financeActor(), command(), p),
  ).rejects.toMatchObject({ status: 403 });
  expect(p.calls).toBe(1);
  expect((await read()).account_id).toBeNull();
  expect(
    await rows(
      pool,
      "select request_id from private.connect_operations where connect_id=$1",
      [a.id],
    ),
  ).toEqual([]);
  await setRequesterFinance(f, true);
  const linked = await connectOperation(
    a.id,
    financeActor(),
    command(),
    new Provider(),
  );
  expect(linked).toMatchObject({ outcome: "linked", replayed: false });
  await pool.query(
    "update private.connect_accounts set sync_error='unavailable',sync_attempts=6 where id=$1",
    [a.id],
  );
  const retry = command("retry", await read());
  const path = `/admin/connect-accounts/${a.id}`;
  expect((await api(path, { token: passwordToken }, retry)).status).toBe(403);
  const queued = await api(path, f.people.requester, retry);
  expect(queued.status, JSON.stringify(queued.data)).toBe(200);
  expect((await api(path, f.people.requester, retry)).data.replayed).toBe(true);
  expect((await read()).ops_retry_count).toBe(1);
  const history = await api(path + "/history", f.people.requester);
  expect(history.status, JSON.stringify(history.data)).toBe(200);
  expect(JSON.stringify(history.data)).not.toMatch(/PRIVATE|acct_/);
  await setRequesterFinance(f, false);
  expect((await api(path + "/history", f.people.requester)).status).toBe(403);
  expect(
    (await api(path, f.people.requester, command("retry", await read())))
      .status,
  ).toBe(403);
}, 45000);
