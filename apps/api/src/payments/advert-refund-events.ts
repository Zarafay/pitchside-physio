import Stripe from "stripe";
import express, { type Express } from "express";
import { createHash } from "node:crypto";
import { z } from "zod";
import { ensure, one, rows, pool, transaction, type DB } from "../db.ts";
import { admins, emit } from "../events.ts";
import { applyAdvertRefundObservation } from "./advert-refund-execution.ts";
const verifier = new Stripe("sk_test_offline_refund_signatures_only");
export const advertRefundEventTypes = [
  "refund.created",
  "refund.updated",
  "refund.failed",
] as const;
const supported = new Set<string>(advertRefundEventTypes);
const states = new Set([
  "pending",
  "requires_action",
  "succeeded",
  "failed",
  "canceled",
]);
const text = (x: unknown, re: RegExp) =>
  typeof x === "string" && x.length <= 255 && re.test(x) ? x : null;
const uuid = (x: unknown) =>
  z.uuid().safeParse(x).success ? (x as string) : null;
export function projectAdvertRefundEvent(e: Stripe.Event, platform?: string) {
  const o: any = e.data?.object;
  ensure(
    e.livemode === false &&
      !e.account &&
      o?.livemode !== true &&
      (!e.context || e.context === platform),
    400,
    "Only platform sandbox refund events are accepted locally.",
  );
  ensure(
    text(e.id, /^evt_[A-Za-z0-9_]+$/) &&
      Number.isSafeInteger(e.created) &&
      e.created >= 0,
    400,
    "Invalid refund event envelope.",
  );
  if (!supported.has(e.type)) return null;
  ensure(
    o?.object === "refund" && text(o.id, /^re_[A-Za-z0-9_]+$/),
    400,
    "Invalid refund event object.",
  );
  const payload = {
    id: o.id,
    object: "refund",
    payment_intent: text(o.payment_intent, /^pi_[A-Za-z0-9_]+$/),
    amount:
      Number.isSafeInteger(o.amount) && o.amount > 0 && o.amount <= 2147483647
        ? o.amount
        : null,
    currency: text(o.currency, /^[a-z]{3}$/),
    status: states.has(o.status) ? o.status : null,
    created:
      Number.isSafeInteger(o.created) && o.created >= 0 ? o.created : null,
    metadata: {
      advert_refund_instruction_id: uuid(
        o.metadata?.advert_refund_instruction_id,
      ),
      advert_order_id: uuid(o.metadata?.advert_order_id),
    },
  };
  const managed =
    Object.hasOwn(o.metadata || {}, "advert_refund_instruction_id") ||
    Object.hasOwn(o.metadata || {}, "advert_order_id");
  const request = typeof e.request === "object" ? e.request : null;
  const request_id = text(request?.id, /^req_[A-Za-z0-9_]+$/);
  const idempotency_key = text(request?.idempotency_key, /^.+$/);
  const fingerprint_material = JSON.stringify({
    type: e.type,
    created: e.created,
    payload,
    managed,
    request_id,
    idempotency_key,
  });
  return {
    id: e.id,
    type: e.type,
    created: e.created,
    payload,
    managed,
    request_id,
    idempotency_key,
    fingerprint_material,
    fingerprint: createHash("sha256")
      .update(fingerprint_material)
      .digest("hex"),
  };
}
export async function storeAdvertRefundEvent(
  db: DB,
  e: NonNullable<ReturnType<typeof projectAdvertRefundEvent>>,
  platform: string,
  source: "webhook" | "provider_api" = "webhook",
) {
  ensure(
    /^acct_[A-Za-z0-9_]+$/.test(platform),
    503,
    "Refund webhook platform is not configured.",
  );
  const known = await one(
    db,
    `select a.id from private.advert_payment_orders a where a.platform_id=$1 and (a.provider_object_id=$2 or a.id=$3 or exists(select 1 from private.advert_refund_instructions r left join private.advert_refund_executions x on x.instruction_id=r.id where r.order_id=a.id and (r.id=$4 or x.provider_refund_id=$5)))`,
    [
      platform,
      e.payload.payment_intent,
      e.payload.metadata.advert_order_id,
      e.payload.metadata.advert_refund_instruction_id,
      e.payload.id,
    ],
  );
  const accept = e.managed || !!known;
  await db.query(
    `insert into private.advert_refund_events(provider_event_id,platform_id,event_type,event_created,object_id,intent_id,instruction_id,order_id,fingerprint,payload,status,processed_at,request_id,idempotency_key,first_source,webhook_received_at,api_recovered_at) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,case when $11='ignored' then clock_timestamp() else null end,$12,$13,$14,case when $14='webhook' then clock_timestamp() end,case when $14='provider_api' then clock_timestamp() end) on conflict(provider_event_id) do nothing`,
    [
      e.id,
      platform,
      e.type,
      e.created,
      e.payload.id,
      accept ? e.payload.payment_intent : null,
      accept ? e.payload.metadata.advert_refund_instruction_id : null,
      accept ? e.payload.metadata.advert_order_id : null,
      e.fingerprint,
      accept ? e.payload : { id: e.payload.id },
      accept ? "pending" : "ignored",
      accept ? e.request_id : null,
      accept ? e.idempotency_key : null,
      source,
    ],
  );
  const saved = await one(
    db,
    "select id,fingerprint,platform_id,status from private.advert_refund_events where provider_event_id=$1 for update",
    [e.id],
  );
  ensure(
    saved.fingerprint === e.fingerprint && saved.platform_id === platform,
    409,
    "Refund event conflicts with its stored receipt.",
  );
  if (saved.status === "ignored" && known) {
    // Same original normalized bytes, now attributable to one pinned advert.
    // SQL records the old minimized receipt and hydrates the inbox atomically.
    // It cannot change the provider fingerprint or manufacture instruction proof.
    await db.query(
      "insert into private.advert_refund_reclassifications(event_id,order_id,source,fingerprint_material) values($1,$2,$3,$4)",
      [saved.id, known.id, source, e.fingerprint_material],
    );
    saved.status = "pending";
  }
  await db.query(
    `update private.advert_refund_events set webhook_received_at=case when $2='webhook' then coalesce(webhook_received_at,clock_timestamp()) else webhook_received_at end,api_recovered_at=case when $2='provider_api' then coalesce(api_recovered_at,clock_timestamp()) else api_recovered_at end where id=$1`,
    [saved.id, source],
  );
  return saved;
}
export async function receiveAdvertRefundEvent(
  raw: Buffer,
  signature: string,
  secret: string,
  platform: string,
) {
  let event: Stripe.Event;
  try {
    event = verifier.webhooks.constructEvent(raw, signature, secret, 300);
  } catch {
    throw Object.assign(
      new Error("Invalid refund webhook signature or timestamp."),
      { status: 400 },
    );
  }
  const projected = projectAdvertRefundEvent(event, platform);
  if (projected)
    await transaction((db) => storeAdvertRefundEvent(db, projected, platform));
  return { received: true };
}
async function review(db: DB, e: any, reason: string, observation?: string) {
  await db.query(
    "update private.advert_refund_events set status='review',error=$2,processed_at=clock_timestamp(),observation_id=coalesce($3,observation_id) where id=$1",
    [e.id, reason, observation || null],
  );
  await emit(
    db,
    "finance.reconciliation_mismatch",
    "advert_refund_event",
    e.id,
    null,
    await admins(db, "finance"),
    { reason, provider_event_id: e.provider_event_id },
  );
}
async function defer(db: DB, e: any, reason: string) {
  if (e.attempts >= 5) return review(db, e, reason);
  await db.query(
    "update private.advert_refund_events set attempts=attempts+1,error=$2,next_attempt_at=clock_timestamp()+($3*interval '1 second') where id=$1",
    [e.id, reason, 15 * 2 ** e.attempts],
  );
}
export function advertRefundCreationProof(
  e: {
    event_type: string;
    event_created: number | string;
    request_id: string | null;
    idempotency_key: string | null;
    payload: { created: number | null };
  },
  instruction: string,
  startedAt: string | Date,
) {
  const start = new Date(startedAt).getTime() / 1000;
  return (
    e.event_type === "refund.created" &&
    !!e.request_id &&
    e.idempotency_key === `pitchside:advert-refund:${instruction}` &&
    Number(e.event_created) >= start - 300 &&
    Number(e.event_created) <= start + 23 * 3600 + 300 &&
    e.payload.created !== null &&
    e.payload.created >= start - 300 &&
    e.payload.created <= start + 23 * 3600 + 300
  );
}
export async function processAdvertRefundEvent(id: string) {
  return transaction(async (db) => {
    const e = await one(
      db,
      "select * from private.advert_refund_events where id=$1 and status='pending' and next_attempt_at<=clock_timestamp() for update skip locked",
      [id],
    );
    if (!e) return;
    const matches = await rows(
      db,
      `select r.id,r.order_id,x.provider_refund_id,x.first_started_at from private.advert_refund_instructions r join private.advert_refund_executions x on x.instruction_id=r.id where r.platform_id=$1 and (r.id=$2 or x.provider_refund_id=$3)`,
      [e.platform_id, e.instruction_id, e.object_id],
    );
    if (!matches.length) return defer(db, e, "missing_execution");
    if (
      matches.length !== 1 ||
      (e.event_type === "refund.failed" && e.payload.status !== "failed")
    )
      return review(db, e, "event_mismatch");
    const r = matches[0];
    // A later asynchronous update proves state, but cannot identify the
    // original request when a create response was lost.
    if (!r.provider_refund_id) {
      if (e.event_type !== "refund.created")
        return defer(db, e, "missing_binding");
      if (!advertRefundCreationProof(e, r.id, r.first_started_at))
        return review(db, e, "event_mismatch");
    }
    const applied = await applyAdvertRefundObservation(
      db,
      r.order_id,
      r.id,
      { event_id: e.id },
      e.platform_id,
      e.payload,
    );
    if (!applied.valid || applied.result.status === "review")
      return review(
        db,
        e,
        applied.valid && applied.result.review_reason === "terminal_conflict"
          ? "terminal_conflict"
          : "response_mismatch",
        applied.observation_id,
      );
    await db.query(
      "update private.advert_refund_events set status='processed',error=null,processed_at=clock_timestamp(),observation_id=$2 where id=$1",
      [e.id, applied.observation_id],
    );
  });
}
export async function processAdvertRefundEvents(limit = 25) {
  const batch = await rows(
    pool,
    "select id from private.advert_refund_events where status='pending' and next_attempt_at<=clock_timestamp() order by received_at,id limit $1",
    [limit],
  );
  for (const e of batch) {
    try {
      await processAdvertRefundEvent(e.id);
    } catch {
      await transaction(async (db) => {
        const current = await one(
          db,
          "select * from private.advert_refund_events where id=$1 and status='pending' for update",
          [e.id],
        );
        if (current) await defer(db, current, "processing_failed");
      });
    }
  }
}
export function advertRefundWebhookRoutes(app: Express) {
  app.post(
    "/api/webhooks/stripe-advert-refunds",
    express.raw({ type: "application/json", limit: "256kb" }),
    async (req, res, next) => {
      try {
        ensure(
          process.env.APP_ENV === "local",
          503,
          "Refund sandbox receiver is local-only.",
        );
        const secret = process.env.STRIPE_ADVERT_REFUND_WEBHOOK_SECRET || "";
        ensure(
          secret.startsWith("whsec_"),
          503,
          "Refund webhook verification is not configured.",
        );
        ensure(Buffer.isBuffer(req.body), 415, "JSON webhook body required.");
        res.json(
          await receiveAdvertRefundEvent(
            req.body,
            req.get("stripe-signature") || "",
            secret,
            process.env.STRIPE_ACCOUNT_ID || "",
          ),
        );
      } catch (e) {
        next(e);
      }
    },
  );
}
