import { randomUUID } from "node:crypto";
import { one, pool, rows, transaction } from "../../apps/api/src/db.ts";
import { prepareAdvertOrder } from "../../apps/api/src/payments/advert-orders.ts";
import {
  projectAdvertEvent,
  storeAdvertEvent,
} from "../../apps/api/src/payments/advert-webhook.ts";
import { processAdvertEvent } from "../../apps/api/src/payments/advert-events.ts";
import { requestAdvertRefund } from "../../apps/api/src/payments/advert-refund-instructions.ts";
import { executeAdvertRefund } from "../../apps/api/src/payments/advert-refund-execution.ts";
import {
  projectAdvertRefundEvent,
  storeAdvertRefundEvent,
  processAdvertRefundEvent,
} from "../../apps/api/src/payments/advert-refund-events.ts";
import { cleanupRefundFixture, type RefundFixture } from "./refund-fixture.ts";
export const reviewPlatform = "acct_refund_review_test";
export const reviewActor = (f: RefundFixture, who = "admin") => ({
  ...f.people[who],
  mfa_verified: true,
  staff_permissions: who === "requester" ? ["finance"] : [],
  auth_session_id: JSON.parse(
    Buffer.from(f.people[who].token.split(".")[1], "base64url").toString(),
  ).session_id,
});
export function reviewEnvelope(object: any, type = "refund.updated") {
  return {
    id: "evt_review_" + randomUUID().replaceAll("-", ""),
    object: "event",
    type,
    created: Math.floor(Date.now() / 1000),
    livemode: false,
    request:
      type === "refund.created"
        ? {
            id: "req_" + randomUUID().replaceAll("-", ""),
            idempotency_key:
              "pitchside:advert-refund:" +
              object.metadata.advert_refund_instruction_id,
          }
        : null,
    data: { object },
  } as any;
}
export async function storeReviewEvent(raw: any, hold = false) {
  const e = await transaction(async (db) => {
    const saved = await storeAdvertRefundEvent(
      db,
      projectAdvertRefundEvent(raw, reviewPlatform)!,
      reviewPlatform,
    );
    await db.query(
      "update private.advert_refund_events set next_attempt_at=clock_timestamp()+interval '1 day' where id=$1",
      [saved.id],
    );
    return saved;
  });
  if (hold) {
    await pool.query(
      "update private.advert_refund_events set attempts=5,next_attempt_at=clock_timestamp() where id=$1",
      [e.id],
    );
    await processAdvertRefundEvent(e.id);
  }
  return one(pool, "select * from private.advert_refund_events where id=$1", [
    e.id,
  ]);
}
export async function heldManagedRefund(
  f: RefundFixture,
  status = "succeeded",
) {
  const j = await one(
    pool,
    "insert into public.jobs(owner_id,payer_id,title,sport,county,venue,starts_at,arrival_at,ends_at,cover_type,status) values($1,$1,'Managed refund review QA','Rugby','Dublin','Synthetic venue',now()+interval '60 days',now()+interval '60 days',now()+interval '120 days','seasonal','awaiting_payment') returning *",
    [f.people.practitioner.id],
  );
  f.jobs.push(j.id);
  const order = await prepareAdvertOrder(
    reviewActor(f, "practitioner"),
    j.id,
    { expected_cycle: 0, expected_version: j.version },
    {
      accountId: reviewPlatform,
      async verifyAccount() {},
      async retrieveIntent() {
        throw Error("unused");
      },
      async createIntent(a: any) {
        return {
          id: "pi_review_" + a.id.replaceAll("-", ""),
          livemode: false,
          status: "requires_payment_method",
          amount: a.amount,
          currency: a.currency,
          metadata: { advert_order_id: a.id, job_id: a.job_id },
          client_secret:
            "pi_review_" + a.id.replaceAll("-", "") + "_secret_PRIVATE",
        };
      },
    },
  );
  let a = await one(
    pool,
    "select * from private.advert_payment_orders where id=$1",
    [order.order_id],
  );
  const capture: any = {
    id: "evt_capture_" + randomUUID().replaceAll("-", ""),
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
  await processAdvertEvent(
    (
      await transaction((db) =>
        storeAdvertEvent(
          db,
          projectAdvertEvent(capture),
          reviewPlatform,
          "webhook",
        ),
      )
    ).id,
  );
  a = await one(
    pool,
    "select * from private.advert_payment_orders where id=$1",
    [order.order_id],
  );
  const r = await requestAdvertRefund(reviewActor(f), a.id, {
    request_id: randomUUID(),
    amount: 1500,
    expected_remaining: a.amount,
    reason: "Synthetic managed refund reconciliation approval",
  });
  const object = {
    id: "re_review_" + r.id.replaceAll("-", ""),
    object: "refund",
    payment_intent: a.provider_object_id,
    amount: 1500,
    currency: "eur",
    created: Math.floor(Date.now() / 1000),
    status,
    metadata: { advert_refund_instruction_id: r.id, advert_order_id: a.id },
    destination_details: { secret: "NEVER_STORE" },
  };
  try {
    await executeAdvertRefund(
      reviewActor(f),
      a.id,
      r.id,
      { expected_revision: 1, action: "dispatch" },
      {
        accountId: reviewPlatform,
        async verifyAccount() {},
        async createRefund() {
          throw Error("Synthetic response loss");
        },
        async retrieveRefund() {
          return object;
        },
      },
    );
  } catch (e: any) {
    if (e.status !== 502) throw e;
  }
  const held = await storeReviewEvent(reviewEnvelope(object), true);
  const selected = reviewEnvelope(object, "refund.created"),
    event = await storeReviewEvent(selected);
  const execution = await one(
    pool,
    "select * from private.advert_refund_executions where instruction_id=$1",
    [r.id],
  );
  return {
    a,
    r,
    object,
    held,
    selected,
    event,
    execution,
    input: {
      command_id: randomUUID(),
      expected_revision: execution.revision,
      event_id: selected.id,
      reason: "Verified original refund event and current provider state",
    },
  };
}
export async function cleanupManagedRefundReviews(
  f: RefundFixture,
  resources: string[] = [],
) {
  const refunds = await rows(
    pool,
    "select id from private.advert_refund_instructions where job_id=any($1::uuid[])",
    [f.jobs],
  );
  const ids = refunds.map((r) => r.id);
  const events = await rows(
    pool,
    "select id from private.advert_refund_events where instruction_id=any($1::uuid[]) or order_id in(select id from private.advert_payment_orders where job_id=any($2::uuid[]))",
    [ids, f.jobs],
  );
  const receipts = await rows(
    pool,
    "delete from private.advert_refund_review_resolutions where instruction_id=any($1::uuid[]) returning id",
    [ids],
  );
  await pool.query(
    "update private.advert_refund_events set observation_id=null where id=any($1::uuid[])",
    [events.map((e) => e.id)],
  );
  await pool.query(
    "delete from private.advert_refund_observations where instruction_id=any($1::uuid[])",
    [ids],
  );
  await pool.query(
    "delete from private.advert_refund_events where id=any($1::uuid[])",
    [events.map((e) => e.id)],
  );
  for (const t of [
    "advert_refund_attempts",
    "advert_refund_executions",
    "advert_refund_decisions",
  ])
    await pool.query(
      "delete from private." + t + " where instruction_id=any($1::uuid[])",
      [ids],
    );
  await pool.query(
    "delete from private.advert_refund_instructions where id=any($1::uuid[])",
    [ids],
  );
  const captures = await rows(
    pool,
    "select id from private.advert_provider_events where job_id=any($1::uuid[])",
    [f.jobs],
  );
  const orders = await rows(
    pool,
    "delete from private.advert_payment_orders where job_id=any($1::uuid[]) returning id",
    [f.jobs],
  );
  await pool.query("delete from public.payments where job_id=any($1::uuid[])", [
    f.jobs,
  ]);
  await pool.query(
    "delete from private.advert_provider_events where id=any($1::uuid[])",
    [captures.map((c) => c.id)],
  );
  await cleanupRefundFixture(f, {
    resources: [
      ...resources,
      ...ids,
      ...events.map((e) => e.id),
      ...receipts.map((e) => e.id),
      ...captures.map((e) => e.id),
      ...orders.map((e) => e.id),
    ],
  });
}
