import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID, createHash } from "node:crypto";
import Stripe from "stripe";
import { pool, one, rows, transaction, type DB } from "../apps/api/src/db.ts";
import { prepareAdvertOrder } from "../apps/api/src/payments/advert-orders.ts";
import {
  projectAdvertEvent,
  storeAdvertEvent,
} from "../apps/api/src/payments/advert-webhook.ts";
import { processAdvertEvent } from "../apps/api/src/payments/advert-events.ts";
import {
  projectAdvertRefundEvent,
  storeAdvertRefundEvent,
  receiveAdvertRefundEvent,
  processAdvertRefundEvent,
} from "../apps/api/src/payments/advert-refund-events.ts";
import {
  claimAdvertRefundScan,
  commitAdvertRefundScanPage,
} from "../apps/api/src/payments/advert-refund-scan.ts";
import {
  advertEventPage,
  advertOrderDetail,
} from "../apps/api/src/payments/advert-history.ts";
import {
  requestAdvertRefund,
  advertRefundSummary,
} from "../apps/api/src/payments/advert-refund-instructions.ts";
import { financeNoticeContext } from "../apps/api/src/finance-notifications.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
const platform = "acct_refund_reclassification",
  secret = "whsec_offline_reclassification",
  stripe = new Stripe("sk_test_offline_only"),
  runtime = runtimePool();
const events: string[] = [],
  scans: string[] = [],
  resources: string[] = [];
let f: RefundFixture;
const actor = (who = "admin") => ({
  ...f.people[who],
  mfa_verified: true,
  auth_session_id: JSON.parse(
    Buffer.from(f.people[who].token.split(".")[1], "base64url").toString(),
  ).session_id,
});
const projection = (e: any) => projectAdvertRefundEvent(e, platform)!;
async function tx<T>(fn: (db: DB) => Promise<T>) {
  const db = await runtime.connect();
  try {
    await db.query("begin");
    const x = await fn(db);
    await db.query("commit");
    return x;
  } catch (e) {
    await db.query("rollback");
    throw e;
  } finally {
    db.release();
  }
}
function event(
  intent = "pi_unmatched_" + randomUUID().replaceAll("-", ""),
): any {
  return {
    id: "evt_reclass_" + randomUUID().replaceAll("-", ""),
    type: "refund.updated",
    livemode: false,
    created: Math.floor(Date.now() / 1000),
    request: {
      id: "req_original_external",
      idempotency_key: "external-request-proof",
    },
    data: {
      object: {
        id: "re_external_" + randomUUID().replaceAll("-", ""),
        object: "refund",
        payment_intent: intent,
        amount: 500,
        currency: "eur",
        status: "succeeded",
        created: Math.floor(Date.now() / 1000),
        metadata: { booking_id: randomUUID(), private: "NEVER_STORE" },
        destination_details: { secret: "NEVER_STORE" },
      },
    },
  };
}
async function signed(e: any, signingSecret = secret) {
  const raw = JSON.stringify(e);
  return receiveAdvertRefundEvent(
    Buffer.from(raw),
    stripe.webhooks.generateTestHeaderString({
      payload: raw,
      secret: signingSecret,
    }),
    secret,
    platform,
  );
}
async function save(e: any, source: "webhook" | "provider_api" = "webhook") {
  const r = await tx((db) =>
    storeAdvertRefundEvent(db, projection(e), platform, source),
  );
  events.push(r.id);
  return one(pool, "select * from private.advert_refund_events where id=$1", [
    r.id,
  ]);
}
// The provider callback arrives while the original PI create response has not
// yet bound its ID locally. No real provider call or financial instruction occurs.
async function prepared() {
  const j = await one(
    pool,
    "insert into public.jobs(owner_id,payer_id,title,sport,county,venue,starts_at,arrival_at,ends_at,cover_type,status) values($1,$1,'Reclassification QA','Rugby','Dublin','Synthetic venue',now()+interval '60 days',now()+interval '60 days',now()+interval '120 days','seasonal','awaiting_payment') returning *",
    [f.people.requester.id],
  );
  f.jobs.push(j.id);
  let e: any, ignored: any;
  const result = await prepareAdvertOrder(
    actor("requester"),
    j.id,
    { expected_cycle: 0, expected_version: j.version },
    {
      accountId: platform,
      async verifyAccount() {},
      async retrieveIntent() {
        throw Error("unused");
      },
      async createIntent(a: any) {
        const id = "pi_reclass_" + a.id.replaceAll("-", "");
        e = event(id);
        await signed(e);
        ignored = await one(
          pool,
          "select * from private.advert_refund_events where provider_event_id=$1",
          [e.id],
        );
        events.push(ignored.id);
        expect(ignored.status).toBe("ignored");
        return {
          id,
          livemode: false,
          amount: a.amount,
          currency: a.currency,
          status: "requires_payment_method",
          metadata: { advert_order_id: a.id, job_id: a.job_id },
          client_secret: id + "_secret_LOCAL",
        };
      },
    },
  );
  let a = await one(
    pool,
    "select * from private.advert_payment_orders where id=$1",
    [result.order_id],
  );
  resources.push(a.id);
  const capture: any = {
    id: "evt_capture_" + a.id.replaceAll("-", ""),
    type: "payment_intent.succeeded",
    created: Math.floor(Date.now() / 1000),
    livemode: false,
    data: {
      object: {
        id: a.provider_object_id,
        amount: a.amount,
        amount_received: a.amount,
        currency: a.currency,
        status: "succeeded",
        livemode: false,
        metadata: { advert_order_id: a.id, job_id: a.job_id },
      },
    },
  };
  const ce = await transaction((db) =>
    storeAdvertEvent(db, projectAdvertEvent(capture), platform, "webhook"),
  );
  resources.push(ce.id);
  await processAdvertEvent(ce.id);
  a = await one(
    pool,
    "select * from private.advert_payment_orders where id=$1",
    [a.id],
  );
  return { a, e, ignored };
}
async function scan() {
  const r = await one(
    pool,
    "insert into private.advert_refund_recovery_runs(account_id,window_start,window_end) values($1,floor(extract(epoch from clock_timestamp()))-600,floor(extract(epoch from clock_timestamp()))) returning *",
    [platform],
  );
  scans.push(r.id);
  return tx((db) => claimAdvertRefundScan(db, platform));
}
async function removeScan(id: string) {
  await pool.query(
    "delete from private.advert_refund_recovery_runs where id=$1",
    [id],
  );
}
beforeAll(async () => {
  f = await createRefundFixture();
}, 30000);
afterAll(async () => {
  if (f) {
    await pool.query(
      "delete from private.advert_refund_recovery_runs where id=any($1::uuid[])",
      [scans],
    );
    await pool.query(
      "delete from private.advert_refund_reclassifications where event_id=any($1::uuid[])",
      [events],
    );
    await pool.query(
      "delete from private.advert_refund_events where id=any($1::uuid[])",
      [events],
    );
    await pool.query(
      "delete from private.advert_payment_orders where job_id=any($1::uuid[])",
      [f.jobs],
    );
    await pool.query(
      "delete from public.payments where job_id=any($1::uuid[])",
      [f.jobs],
    );
    await pool.query(
      "delete from private.advert_provider_events where job_id=any($1::uuid[])",
      [f.jobs],
    );
    await cleanupRefundFixture(f, {
      resources: [...resources, ...events, ...scans],
    });
  }
  await runtime.end();
  await pool.end();
}, 30000);
it("keeps the original normalized fingerprint and strips private provider fields", () => {
  const e = projection(event());
  expect(
    createHash("sha256").update(e.fingerprint_material).digest("hex"),
  ).toBe(e.fingerprint);
  expect(JSON.parse(e.fingerprint_material)).toEqual({
    type: e.type,
    created: e.created,
    payload: e.payload,
    managed: e.managed,
    request_id: e.request_id,
    idempotency_key: e.idempotency_key,
  });
  expect(e.fingerprint_material).not.toContain("NEVER_STORE");
  expect(e.fingerprint_material).not.toContain("booking_id");
});
it("rehydrates a signed ignored callback only after the original payment mapping exists", async () => {
  const { a, e, ignored } = await prepared();
  await signed(e);
  const current = await one(
    pool,
    "select * from private.advert_refund_events where id=$1",
    [ignored.id],
  );
  expect(current).toMatchObject({
    id: ignored.id,
    status: "pending",
    order_id: a.id,
    intent_id: a.provider_object_id,
    first_source: "webhook",
    fingerprint: ignored.fingerprint,
  });
  expect(current.received_at).toEqual(ignored.received_at);
  expect(current.webhook_received_at).toEqual(ignored.webhook_received_at);
  expect(current.api_recovered_at).toBeNull();
  expect(current.payload).toEqual(projection(e).payload);
  expect(current.instruction_id).toBeNull();
  expect(current.payload.metadata.advert_refund_instruction_id).toBeNull();
  const receipt = await one(
    pool,
    "select * from private.advert_refund_reclassifications where event_id=$1",
    [ignored.id],
  );
  expect(receipt.original_payload).toEqual({ id: e.data.object.id });
  expect(receipt.original_processed_at).toEqual(ignored.processed_at);
  expect(receipt.source).toBe("webhook");
  expect(
    await rows(
      pool,
      "select id from private.audit where resource_id=$1 and event='advert.refund_event_reclassified'",
      [ignored.id],
    ),
  ).toHaveLength(1);
});
it("recovers ignored events through an atomic restricted-runtime scan page and preserves the first channel", async () => {
  const { a, e, ignored } = await prepared(),
    c = await scan();
  try {
    expect(
      await tx((db) =>
        commitAdvertRefundScanPage(db, c, { data: [e], has_more: false }),
      ),
    ).toBe(true);
    const saved = await one(
      pool,
      "select * from private.advert_refund_events where id=$1",
      [ignored.id],
    );
    expect(saved.order_id).toBe(a.id);
    expect(saved.first_source).toBe("webhook");
    expect(saved.api_recovered_at).toBeTruthy();
    expect(
      await one(
        pool,
        "select source from private.advert_refund_reclassifications where event_id=$1",
        [ignored.id],
      ),
    ).toEqual({ source: "provider_api" });
    expect(
      await one(
        pool,
        "select events_imported,status from private.advert_refund_recovery_runs where id=$1",
        [c.id],
      ),
    ).toEqual({ events_imported: 1, status: "succeeded" });
  } finally {
    await removeScan(c.id);
  }
});
it("keeps missing-instruction refunds held, visible to finance, and generates a local review email without a refund ledger", async () => {
  const { a, e, ignored } = await prepared();
  await save(e, "provider_api");
  expect((await advertRefundSummary(runtime, a, true)).can_request).toBe(false);
  await expect(
    requestAdvertRefund(actor(), a.id, {
      request_id: randomUUID(),
      amount: 500,
      expected_remaining: a.amount,
      reason: "Cannot refund over unmatched recovered evidence",
    }),
  ).rejects.toHaveProperty("status", 409);
  await pool.query(
    "update private.advert_refund_events set attempts=5,next_attempt_at=clock_timestamp() where id=$1",
    [ignored.id],
  );
  await processAdvertRefundEvent(ignored.id);
  const queue = await advertEventPage(actor(), {
    q: ignored.id,
    filter: "review",
  });
  expect(queue.items).toHaveLength(1);
  expect(queue.items[0]).toMatchObject({
    advert_order_id: a.id,
    error: "missing_execution",
    reclassification_source: "provider_api",
  });
  expect(queue.items[0].reclassified_at).toBeTruthy();
  const financeDetail = await advertOrderDetail(actor(), a.id);
  expect(financeDetail.refunds.evidence_hold).toBe(true);
  expect(financeDetail.refunds.can_request).toBe(false);
  const payerDetail = await advertOrderDetail(actor("requester"), a.id);
  expect(payerDetail.refunds).not.toHaveProperty("evidence_hold");
  expect(payerDetail.refunds).not.toHaveProperty("unavailable_reason");
  expect(JSON.stringify(queue)).not.toContain("external-request-proof");
  expect(JSON.stringify(queue)).not.toContain("fingerprint_material");
  await expect(
    advertEventPage(actor("requester"), { q: ignored.id }),
  ).rejects.toHaveProperty("status", 403);
  const notice = await one(
    pool,
    "select * from private.outbox where resource_type='advert_refund_event' and resource_id=$1",
    [ignored.id],
  );
  expect(
    (await waitForNotificationCapture(notice.id, actor().id)).delivery.href,
  ).toBe("/finance?tab=advert_events&q=" + ignored.id);
  expect(await financeNoticeContext(runtime, notice, a.payer_id)).toBeNull();
  expect(
    await rows(
      pool,
      "select id from public.payments where job_id=$1 and kind='refund'",
      [a.job_id],
    ),
  ).toHaveLength(0);
  expect(
    await one(
      pool,
      "select status from private.advert_payment_orders where id=$1",
      [a.id],
    ),
  ).toEqual({ status: "published" });
}, 30000);
it("rejects a forged callback before it can reclassify an ignored event", async () => {
  const { e, ignored } = await prepared();
  await expect(signed(e, "whsec_wrong")).rejects.toHaveProperty("status", 400);
  expect(
    await one(
      pool,
      "select status from private.advert_refund_events where id=$1",
      [ignored.id],
    ),
  ).toEqual({ status: "ignored" });
  expect(
    await one(
      pool,
      "select event_id from private.advert_refund_reclassifications where event_id=$1",
      [ignored.id],
    ),
  ).toBeUndefined();
});
it("rejects changed provider evidence and rolls back provenance instead of replacing the original hash", async () => {
  const { e, ignored } = await prepared();
  e.data.object.amount++;
  await expect(save(e, "provider_api")).rejects.toHaveProperty("status", 409);
  expect(
    await one(
      pool,
      "select status,fingerprint,api_recovered_at from private.advert_refund_events where id=$1",
      [ignored.id],
    ),
  ).toEqual({
    status: "ignored",
    fingerprint: ignored.fingerprint,
    api_recovered_at: null,
  });
});
it("deduplicates concurrent webhook and API reclassification into one immutable receipt and audit", async () => {
  const { e, ignored } = await prepared();
  await Promise.all([
    signed(e),
    save(e, "provider_api"),
    save(e, "provider_api"),
  ]);
  expect(
    await rows(
      pool,
      "select event_id from private.advert_refund_reclassifications where event_id=$1",
      [ignored.id],
    ),
  ).toHaveLength(1);
  expect(
    await rows(
      pool,
      "select id from private.audit where resource_id=$1 and event='advert.refund_event_reclassified'",
      [ignored.id],
    ),
  ).toHaveLength(1);
  const r = await one(
    pool,
    "select * from private.advert_refund_events where id=$1",
    [ignored.id],
  );
  expect(r.api_recovered_at).toBeTruthy();
  expect(r.webhook_received_at).toEqual(ignored.webhook_received_at);
});
it("leaves unrelated receipts minimized even after repeated authenticated delivery", async () => {
  const e = event(),
    first = await save(e);
  await save(e, "provider_api");
  expect(
    await one(
      pool,
      "select status,payload,intent_id from private.advert_refund_events where id=$1",
      [first.id],
    ),
  ).toEqual({
    status: "ignored",
    payload: { id: e.data.object.id },
    intent_id: null,
  });
  expect(
    await one(
      pool,
      "select event_id from private.advert_refund_reclassifications where event_id=$1",
      [first.id],
    ),
  ).toBeUndefined();
});
it("rejects SQL reclassification with altered bytes or a different advert binding", async () => {
  const x = await prepared(),
    other = await prepared();
  for (const [material, order] of [
    [projection(x.e).fingerprint_material + " ", x.a.id],
    [projection(x.e).fingerprint_material, other.a.id],
  ]) {
    await expect(
      tx((db) =>
        db.query(
          "insert into private.advert_refund_reclassifications(event_id,order_id,source,fingerprint_material) values($1,$2,$3,$4)",
          [x.ignored.id, order, "provider_api", material],
        ),
      ),
    ).rejects.toHaveProperty("code", "23514");
  }
  expect(
    await one(
      pool,
      "select status from private.advert_refund_events where id=$1",
      [x.ignored.id],
    ),
  ).toEqual({ status: "ignored" });
});
it("blocks direct status promotion, browser access and runtime evidence edits at the database boundary", async () => {
  const { e, ignored } = await prepared();
  await expect(
    tx((db) =>
      db.query(
        "update private.advert_refund_events set status='pending',processed_at=null where id=$1",
        [ignored.id],
      ),
    ),
  ).rejects.toHaveProperty("code", "42501");
  await save(e, "provider_api");
  for (const sql of [
    "update private.advert_refund_reclassifications set source=source",
    "delete from private.advert_refund_reclassifications",
    "update private.advert_refund_events set payload='{}'",
  ]) {
    await expect(tx((db) => db.query(sql))).rejects.toHaveProperty(
      "code",
      "42501",
    );
  }
  await expect(
    transaction((db) =>
      db.query(
        "update private.advert_refund_reclassifications set created_at=clock_timestamp() where event_id=$1",
        [ignored.id],
      ),
    ),
  ).rejects.toHaveProperty("code", "42501");
  for (const role of ["anon", "authenticated"])
    await expect(
      transaction(async (db) => {
        await db.query(`set local role ${role}`);
        await db.query("select * from private.advert_refund_reclassifications");
      }),
    ).rejects.toHaveProperty("code", "42501");
  expect(
    (
      await one(
        pool,
        "select has_function_privilege('pitchside_api','private.apply_advert_refund_reclassification()','execute') allowed",
      )
    ).allowed,
  ).toBe(false);
});
it("rolls back hydration, audit, provenance and coverage when the last scan event conflicts", async () => {
  const { a, e, ignored } = await prepared(),
    bad = event(a.provider_object_id);
  bad.created = e.created;
  bad.data.object.metadata = { advert_order_id: a.id };
  await save(bad);
  bad.data.object.amount++;
  const c = await scan();
  try {
    await expect(
      tx((db) =>
        commitAdvertRefundScanPage(db, c, { data: [e, bad], has_more: false }),
      ),
    ).rejects.toHaveProperty("status", 409);
    expect(
      await one(
        pool,
        "select status,payload,api_recovered_at from private.advert_refund_events where id=$1",
        [ignored.id],
      ),
    ).toEqual({
      status: "ignored",
      payload: { id: e.data.object.id },
      api_recovered_at: null,
    });
    expect(
      await one(
        pool,
        "select event_id from private.advert_refund_reclassifications where event_id=$1",
        [ignored.id],
      ),
    ).toBeUndefined();
    expect(
      await rows(
        pool,
        "select id from private.audit where event='advert.refund_event_reclassified' and resource_id=$1",
        [ignored.id],
      ),
    ).toHaveLength(0);
    expect(
      await one(
        pool,
        "select pages,events_imported from private.advert_refund_recovery_runs where id=$1",
        [c.id],
      ),
    ).toEqual({ pages: 0, events_imported: 0 });
  } finally {
    await removeScan(c.id);
  }
});
