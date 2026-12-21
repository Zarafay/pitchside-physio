import { beforeAll, afterAll, afterEach, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { authAdmin } from "../apps/api/src/auth.ts";
import { prepareAdvertOrder } from "../apps/api/src/payments/advert-orders.ts";
import {
  storeAdvertEvent,
  projectAdvertEvent,
} from "../apps/api/src/payments/advert-webhook.ts";
import { processAdvertEvent } from "../apps/api/src/payments/advert-events.ts";
import {
  requestAdvertRefund,
  advertRefundSummary,
  cancelAdvertRefund,
} from "../apps/api/src/payments/advert-refund-instructions.ts";
import { deletionHolds } from "../apps/api/src/deletion-requests.ts";
import {
  startAccountClosure,
  closurePolicy,
  processAccountClosures,
} from "../apps/api/src/account-closure.ts";
import { buildAccountExport } from "../apps/api/src/account-export.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
let f: RefundFixture;
const runtime = runtimePool(),
  resources: string[] = [],
  requests: string[] = [];
let currentJobs: string[] = [];
const actor = (name = "admin") => ({
  ...f.people[name],
  mfa_verified: true,
  auth_session_id: JSON.parse(
    Buffer.from(f.people[name].token.split(".")[1], "base64url").toString(),
  ).session_id,
});
async function job(who = "practitioner") {
  const u = actor(who),
    j = await one(
      pool,
      "insert into public.jobs(owner_id,payer_id,title,sport,county,venue,starts_at,arrival_at,ends_at,cover_type,status) values($1,$1,'Advert financial privacy QA','Rugby','Dublin','Synthetic venue',now()+interval '60 days',now()+interval '60 days',now()+interval '120 days','seasonal','awaiting_payment') returning *",
      [u.id],
    );
  f.jobs.push(j.id);
  currentJobs.push(j.id);
  return j;
}
async function prepared(capture = true, who = "practitioner") {
  const j = await job(who);
  const r = await prepareAdvertOrder(
    actor(who),
    j.id,
    { expected_cycle: 0, expected_version: j.version },
    {
      accountId: "acct_privacy",
      async verifyAccount() {},
      async retrieveIntent() {
        throw Error("Unused");
      },
      async createIntent(a: any) {
        const id = "pi_privacy_" + a.id.replaceAll("-", "");
        return {
          id,
          livemode: false,
          status: "requires_payment_method",
          amount: a.amount,
          currency: a.currency,
          metadata: { advert_order_id: a.id, job_id: a.job_id },
          client_secret: id + "_secret_PRIVATE",
        };
      },
    },
  );
  let a = await one(
    pool,
    "select * from private.advert_payment_orders where id=$1",
    [r.order_id],
  );
  if (capture) {
    const e: any = {
      id: "evt_privacy_" + a.id.replaceAll("-", ""),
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
    const saved = await transaction((db) =>
      storeAdvertEvent(db, projectAdvertEvent(e), a.platform_id, "webhook"),
    );
    await processAdvertEvent(saved.id);
    a = await one(
      pool,
      "select * from private.advert_payment_orders where id=$1",
      [a.id],
    );
  }
  await pool.query("update public.jobs set status='closed' where id=$1", [
    j.id,
  ]);
  return a;
}
const instruction = (a: any) => ({
  request_id: randomUUID(),
  amount: 1000,
  expected_remaining: a.amount,
  reason: "PRIVATE FINANCE NOTE: synthetic refund decision",
});
async function ready(uid = f.people.practitioner.id) {
  const r = await one(
    pool,
    "insert into private.deletion_requests(user_id,status,ready_until,retention_policy) values($1,'ready',clock_timestamp()+interval '1 day',$2) returning *",
    [uid, closurePolicy.id],
  );
  requests.push(r.id);
  resources.push(r.id);
  return r;
}
beforeAll(async () => {
  f = await createRefundFixture();
}, 30000);
afterEach(async () => {
  if (!f) return;
  await pool.query(
    "delete from private.account_closures where request_id=any($1::uuid[])",
    [requests],
  );
  await pool.query(
    "delete from private.deletion_requests where id=any($1::uuid[])",
    [requests],
  );
  const decisions = await rows(
    pool,
    "delete from private.advert_refund_decisions where instruction_id in(select id from private.advert_refund_instructions where job_id=any($1::uuid[])) returning id",
    [currentJobs],
  );
  const instructions = await rows(
    pool,
    "delete from private.advert_refund_instructions where job_id=any($1::uuid[]) returning id",
    [currentJobs],
  );
  const events = await rows(
    pool,
    "select id from private.advert_provider_events where job_id=any($1::uuid[])",
    [currentJobs],
  );
  const orders = await rows(
    pool,
    "delete from private.advert_payment_orders where job_id=any($1::uuid[]) returning id",
    [currentJobs],
  );
  await pool.query(
    "delete from public.payments where job_id=any($1::uuid[]) and kind='advert'",
    [currentJobs],
  );
  await pool.query(
    "delete from private.advert_provider_events where id=any($1::uuid[])",
    [events.map((x) => x.id)],
  );
  resources.push(
    ...[...decisions, ...instructions, ...events, ...orders].map((x) => x.id),
  );
  await pool.query("delete from public.jobs where id=any($1::uuid[])", [
    currentJobs,
  ]);
  currentJobs = [];
});
afterAll(async () => {
  if (f) await cleanupRefundFixture(f, { resources });
  await runtime.end();
  await pool.end();
}, 30000);

it("blocks closure for unresolved orders even after the advert is closed", async () => {
  const a = await prepared(false),
    r = await ready();
  expect((await deletionHolds(pool, a.payer_id)).counts).toMatchObject({
    open_requests: 0,
    advert_payment_review: 1,
    advert_refund_review: 0,
  });
  await expect(
    startAccountClosure(a.payer_id, r.id, r.version),
  ).rejects.toHaveProperty("status", 409);
  await expect(
    runtime.query(
      "update public.profiles set account_state='closing' where id=$1",
      [a.payer_id],
    ),
  ).rejects.toHaveProperty("code", "42501");
  // Runtime cannot bypass the reviewed closure function. Even a privileged
  // direct state change must still satisfy the financial-obligation trigger.
  await expect(
    pool.query(
      "update public.profiles set account_state='closing' where id=$1",
      [a.payer_id],
    ),
  ).rejects.toHaveProperty("code", "23514");
  expect(
    (
      await one(pool, "select account_state from public.profiles where id=$1", [
        a.payer_id,
      ])
    ).account_state,
  ).toBe("active");
});
it("counts pending/refund review independently and releases the reservation only after cancellation", async () => {
  const a = await prepared(),
    r = await requestAdvertRefund(actor(), a.id, instruction(a)),
    closure = await ready();
  expect((await deletionHolds(runtime, a.payer_id)).counts).toMatchObject({
    advert_payment_review: 0,
    advert_refund_review: 1,
    advert_event_review: 0,
  });
  await expect(
    startAccountClosure(a.payer_id, closure.id, closure.version),
  ).rejects.toHaveProperty("status", 409);
  await cancelAdvertRefund(actor(), a.id, r.id, {
    command_id: randomUUID(),
    expected_revision: 1,
    reason: "Cancel unsent instruction before account closure",
  });
  expect(
    (await deletionHolds(runtime, a.payer_id)).counts.advert_refund_review,
  ).toBe(0);
});
it("blocks closure on contradictory provider evidence without changing a published receipt", async () => {
  const a = await prepared();
  await transaction(async (db) => {
    const e: any = {
      id: "evt_conflicting_" + a.id.replaceAll("-", ""),
      type: "payment_intent.succeeded",
      created: Math.floor(Date.now() / 1000),
      livemode: false,
      data: {
        object: {
          id: a.provider_object_id,
          livemode: false,
          status: "succeeded",
          amount: 1,
          amount_received: 1,
          currency: "eur",
          metadata: { advert_order_id: a.id, job_id: a.job_id },
        },
      },
    };
    const saved = await storeAdvertEvent(
      db,
      projectAdvertEvent(e),
      a.platform_id,
      "webhook",
    );
    await db.query(
      "update private.advert_provider_events set status='review',error='event_mismatch' where id=$1",
      [saved.id],
    );
  });
  expect((await deletionHolds(runtime, a.payer_id)).counts).toMatchObject({
    advert_payment_review: 0,
    advert_event_review: 1,
  });
  expect(
    (
      await one(
        pool,
        "select status from private.advert_payment_orders where id=$1",
        [a.id],
      )
    ).status,
  ).toBe("published");
  const r = await ready();
  await expect(
    startAccountClosure(a.payer_id, r.id, r.version),
  ).rejects.toHaveProperty("status", 409);
});
it("exports only the original payer's safe advert/refund records in one snapshot", async () => {
  const a = await prepared(),
    foreign = await prepared(true, "requester");
  const r = await requestAdvertRefund(actor(), a.id, instruction(a));
  await cancelAdvertRefund(actor(), a.id, r.id, {
    command_id: randomUUID(),
    expected_revision: 1,
    reason: "PRIVATE CANCEL NOTE retained only for finance",
  });
  const x = JSON.parse((await buildAccountExport(runtime, a.payer_id)).payload);
  expect(x.sections.advert_payment_orders).toHaveLength(1);
  expect(x.sections.advert_payment_orders[0].id).toBe(a.id);
  expect(x.sections.advert_payment_history).toHaveLength(1);
  expect(x.sections.advert_refund_instructions[0].status).toBe("cancelled");
  expect(x.sections.advert_refund_history.map((d: any) => d.status)).toEqual([
    "queued",
    "cancelled",
  ]);
  const encoded = JSON.stringify([
    x.sections.advert_payment_orders,
    x.sections.advert_payment_history,
    x.sections.advert_refund_instructions,
    x.sections.advert_refund_history,
  ]);
  for (const secret of [
    a.provider_object_id,
    a.platform_id,
    actor().auth_session_id,
    "PRIVATE FINANCE",
    "PRIVATE CANCEL",
    foreign.id,
    f.people.admin.id,
  ])
    expect(encoded).not.toContain(secret);
  expect(
    JSON.parse((await buildAccountExport(runtime, f.people.admin.id)).payload)
      .sections.advert_payment_orders,
  ).toEqual([]);
});

it("waits for an in-flight refund reservation before closure and then refuses closure", async () => {
  const a = await prepared(),
    r = await ready(),
    c = await runtime.connect();
  let closing: Promise<any> | undefined;
  try {
    await c.query("begin");
    await c.query(
      "select pg_advisory_xact_lock_shared(hashtextextended('advert-payer:'||$1,0))",
      [a.payer_id],
    );
    await c.query(
      "insert into private.advert_refund_instructions(id,order_id,job_id,payer_id,capture_ledger_id,platform_id,object_id,amount,currency,expected_remaining,reason,actor_id,auth_session_id) values($1,$2,$3,$4,$5,$6,$7,1000,'eur',$8,'Concurrent refund decision',$9,$10)",
      [
        randomUUID(),
        a.id,
        a.job_id,
        a.payer_id,
        a.paid_ledger_id,
        a.platform_id,
        a.provider_object_id,
        a.amount,
        f.people.admin.id,
        actor().auth_session_id,
      ],
    );
    closing = startAccountClosure(a.payer_id, r.id, r.version).then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    await expect
      .poll(
        async () =>
          !!(await one(
            pool,
            "select 1 from pg_stat_activity where wait_event='advisory' and query like '%pg_advisory_xact_lock(%advert-payer:%'",
          )),
        { timeout: 5000 },
      )
      .toBe(true);
    await c.query("commit");
    expect((await closing).error.status).toBe(409);
  } finally {
    await c.query("rollback");
    c.release();
    if (closing) await closing;
  }
});
it("lets closure win the payer gate and rejects a later refund without inserting it", async () => {
  // Privileged fixture setup models the freeze performed by the restricted
  // security-definer closure function; refund writes retain runtime grants.
  const a = await prepared(),
    c = await pool.connect();
  let refund: Promise<any> | undefined;
  try {
    await c.query("begin");
    await c.query(
      "select pg_advisory_xact_lock(hashtextextended('advert-payer:'||$1,0))",
      [a.payer_id],
    );
    await c.query(
      "update public.profiles set account_state='closing' where id=$1",
      [a.payer_id],
    );
    refund = requestAdvertRefund(actor(), a.id, instruction(a)).then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    await expect
      .poll(
        async () =>
          !!(await one(
            pool,
            "select 1 from pg_stat_activity where wait_event='advisory' and query like '%pg_advisory_xact_lock_shared(%advert-payer:%'",
          )),
        { timeout: 5000 },
      )
      .toBe(true);
    await c.query("commit");
    expect((await refund).error.status).toBe(409);
    expect(
      await one(
        pool,
        "select count(*)::int n from private.advert_refund_instructions where order_id=$1",
        [a.id],
      ),
    ).toEqual({ n: 0 });
  } finally {
    await c.query("rollback");
    c.release();
    if (refund) await refund;
    await pool.query(
      "update public.profiles set account_state='active' where id=$1",
      [a.payer_id],
    );
  }
});
it("fails direct SQL insert promptly if a closure gate is held, and denies non-active payers", async () => {
  // Privileged fixture setup models the freeze performed by the restricted
  // security-definer closure function; refund writes retain runtime grants.
  const a = await prepared(),
    c = await pool.connect();
  const sql =
    "insert into private.advert_refund_instructions(id,order_id,job_id,payer_id,capture_ledger_id,platform_id,object_id,amount,currency,expected_remaining,reason,actor_id,auth_session_id) values($1,$2,$3,$4,$5,$6,$7,1000,'eur',$8,'Direct SQL finance decision',$9,$10)";
  const values = [
    randomUUID(),
    a.id,
    a.job_id,
    a.payer_id,
    a.paid_ledger_id,
    a.platform_id,
    a.provider_object_id,
    a.amount,
    f.people.admin.id,
    actor().auth_session_id,
  ];
  try {
    await c.query("begin");
    await c.query(
      "select pg_advisory_xact_lock(hashtextextended('advert-payer:'||$1,0))",
      [a.payer_id],
    );
    await expect(runtime.query(sql, values)).rejects.toHaveProperty(
      "code",
      "40001",
    );
    await c.query(
      "update public.profiles set account_state='closing' where id=$1",
      [a.payer_id],
    );
    await c.query("commit");
    await expect(runtime.query(sql, values)).rejects.toHaveProperty(
      "code",
      "23514",
    );
  } finally {
    await c.query("rollback");
    c.release();
    await pool.query(
      "update public.profiles set account_state='active' where id=$1",
      [a.payer_id],
    );
  }
});

it("rejects a new advert order after closure wins, before any provider request", async () => {
  const j = await job(),
    u = actor("practitioner"),
    c = await pool.connect();
  let preparing: Promise<any> | undefined;
  let providerCalls = 0;
  const provider = {
    accountId: "acct_privacy",
    async verifyAccount() {
      providerCalls++;
    },
    async retrieveIntent(): Promise<any> {
      providerCalls++;
      throw Error("Unexpected provider read");
    },
    async createIntent(): Promise<any> {
      providerCalls++;
      throw Error("Unexpected provider write");
    },
  };
  try {
    await c.query("begin");
    await c.query(
      "select pg_advisory_xact_lock(hashtextextended('advert-payer:'||$1,0))",
      [u.id],
    );
    await c.query(
      "update public.profiles set account_state='closing' where id=$1",
      [u.id],
    );
    preparing = prepareAdvertOrder(
      u,
      j.id,
      { expected_cycle: 0, expected_version: j.version },
      provider,
    ).then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    await expect
      .poll(
        async () =>
          !!(await one(
            pool,
            "select 1 from pg_stat_activity where wait_event='advisory' and query like '%pg_advisory_xact_lock_shared(%advert-payer:%'",
          )),
        { timeout: 5000 },
      )
      .toBe(true);
    await c.query("commit");
    expect((await preparing).error.status).toBe(403);
    expect(providerCalls).toBe(0);
    expect(
      await one(
        pool,
        "select count(*)::int n from private.advert_payment_orders where job_id=$1",
        [j.id],
      ),
    ).toEqual({ n: 0 });
    await expect(
      runtime.query(
        "insert into private.advert_payment_orders(job_id,payer_id,target_cycle,job_version,amount,currency,duration_days,policy_version,platform_id,advert_title) values($1,$2,1,$3,1000,'eur',30,'privacy-test','acct_privacy','Closed payer test')",
        [j.id, u.id, j.version],
      ),
    ).rejects.toHaveProperty("code", "23514");
  } finally {
    await c.query("rollback");
    c.release();
    if (preparing) await preparing;
    await pool.query(
      "update public.profiles set account_state='active' where id=$1",
      [u.id],
    );
  }
});

it("retains cancelled instructions and immutable receipts through real local account closure", async () => {
  const a = await prepared(true, "requester"),
    command = instruction(a),
    r = await requestAdvertRefund(actor(), a.id, command);
  await cancelAdvertRefund(actor(), a.id, r.id, {
    command_id: randomUUID(),
    expected_revision: 1,
    reason: "Complete unsent instruction before final closure",
  });
  const before = await rows(
    pool,
    "select * from private.advert_refund_decisions where instruction_id=$1 order by revision",
    [r.id],
  );
  const closing = await ready(a.payer_id);
  await startAccountClosure(a.payer_id, closing.id, closing.version);
  await expect
    .poll(
      async () => {
        await processAccountClosures();
        return (
          await one(
            pool,
            "select status from private.account_closures where request_id=$1",
            [closing.id],
          )
        ).status;
      },
      { timeout: 15000 },
    )
    .toBe("completed");
  const report = await one(
    pool,
    "select retention_report from private.account_closures where request_id=$1",
    [closing.id],
  );
  expect(report.retention_report).toMatchObject({
    advert_payment_orders: 1,
    advert_refund_instructions: 1,
    advert_refund_decisions: 2,
    advert_provider_events: 1,
    policy_approved_for_launch: false,
  });
  expect(
    await rows(
      runtime,
      "select * from private.advert_refund_decisions where instruction_id=$1 order by revision",
      [r.id],
    ),
  ).toEqual(before);
  expect(
    (
      await one(
        runtime,
        "select status from private.advert_refund_instructions where id=$1",
        [r.id],
      )
    ).status,
  ).toBe("cancelled");
  expect(
    (
      await one(pool, "select account_state from public.profiles where id=$1", [
        a.payer_id,
      ])
    ).account_state,
  ).toBe("closed");
  expect(
    (await authAdmin.auth.admin.getUserById(a.payer_id)).data.user?.deleted_at,
  ).toBeTruthy();
  expect((await advertRefundSummary(runtime, a, true)).can_request).toBe(false);
  expect((await requestAdvertRefund(actor(), a.id, command)).id).toBe(r.id);
  await expect(
    requestAdvertRefund(actor(), a.id, instruction(a)),
  ).rejects.toHaveProperty("status", 409);
});
