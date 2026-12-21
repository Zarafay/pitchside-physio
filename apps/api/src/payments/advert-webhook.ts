import Stripe from "stripe";
import express, { type Express } from "express";
import { createHash } from "node:crypto";
import { z } from "zod";
import { ensure, one, transaction, type DB } from "../db.ts";

const verifier = new Stripe("sk_test_offline_advert_signature_only");
export const advertEventStatuses: Record<string, string> = {
  "payment_intent.succeeded": "succeeded",
  "payment_intent.payment_failed": "requires_payment_method",
  "payment_intent.processing": "processing",
  "payment_intent.requires_action": "requires_action",
  "payment_intent.canceled": "canceled",
};
const uuid = (value: unknown) =>
  z.uuid().safeParse(value).success ? (value as string) : null;
const amount = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
// Never persist card/billing data, arbitrary metadata, client secrets or raw bodies.
export function verifyAdvertEvent(
  raw: Buffer,
  signature: string,
  secret: string,
) {
  let e: Stripe.Event;
  try {
    e = verifier.webhooks.constructEvent(raw, signature, secret, 300);
  } catch {
    throw Object.assign(
      new Error("Invalid advert webhook signature or timestamp."),
      { status: 400 },
    );
  }
  return projectAdvertEvent(e);
}

// Only after signature verification or authenticated, pinned-account API retrieval.
export function projectAdvertEvent(e: Stripe.Event) {
  const o = e.data?.object as any;
  ensure(
    e.livemode === false && !e.account && o?.livemode !== true,
    400,
    "Only platform sandbox events are accepted locally.",
  );
  ensure(
    /^evt_[A-Za-z0-9_]+$/.test(e.id) &&
      Number.isSafeInteger(e.created) &&
      e.created >= 0 &&
      typeof e.type === "string" &&
      e.type.length <= 100 &&
      typeof o?.id === "string" &&
      o.id.length <= 255,
    400,
    "Invalid advert event envelope.",
  );
  const supported = Object.hasOwn(advertEventStatuses, e.type);
  const managed =
    supported && Object.hasOwn(o.metadata || {}, "advert_order_id");
  const payload = supported
    ? {
        id: o.id,
        status: Object.values(advertEventStatuses).includes(o.status)
          ? o.status
          : null,
        amount: amount(o.amount),
        amount_received: amount(o.amount_received),
        currency:
          typeof o.currency === "string" && /^[a-z]{3}$/.test(o.currency)
            ? o.currency
            : null,
        advert_order_id: uuid(o.metadata?.advert_order_id),
        job_id: uuid(o.metadata?.job_id),
      }
    : { id: o.id };
  return {
    id: e.id,
    type: e.type,
    created: e.created,
    supported,
    managed,
    payload,
    fingerprint: createHash("sha256")
      .update(
        JSON.stringify({ type: e.type, created: e.created, payload, managed }),
      )
      .digest("hex"),
  };
}

export async function receiveAdvertEvent(
  raw: Buffer,
  signature: string,
  secret: string,
  platformId: string,
) {
  ensure(
    /^acct_[A-Za-z0-9_]+$/.test(platformId || ""),
    503,
    "Advert webhook account is not configured.",
  );
  const e = verifyAdvertEvent(raw, signature, secret);
  await transaction((db) => storeAdvertEvent(db, e, platformId, "webhook"));
  return { received: true };
}

export async function storeAdvertEvent(
  db: DB,
  e: ReturnType<typeof projectAdvertEvent>,
  platformId: string,
  source: "webhook" | "provider_api",
) {
  ensure(
    /^acct_[A-Za-z0-9_]+$/.test(platformId || ""),
    503,
    "Advert provider account is not configured.",
  );
  const known =
    e.supported &&
    !e.managed &&
    (await one(
      db,
      "select 1 from private.advert_payment_orders where provider_object_id=$1",
      [e.payload.id],
    ));
  const accept = e.supported && (e.managed || !!known);
  await db.query(
    `insert into private.advert_provider_events(provider_event_id,platform_id,event_type,object_id,order_id,job_id,event_created,fingerprint,payload,status,processed_at,first_source,webhook_received_at,api_recovered_at)
    values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,case when $10='ignored' then clock_timestamp() else null end,$11,case when $11='webhook' then clock_timestamp() end,case when $11='provider_api' then clock_timestamp() end) on conflict(provider_event_id) do nothing`,
    [
      e.id,
      platformId,
      e.type,
      e.payload.id,
      e.payload.advert_order_id || null,
      e.payload.job_id || null,
      e.created,
      e.fingerprint,
      e.payload,
      accept ? "pending" : "ignored",
      source,
    ],
  );
  const saved = await one(
    db,
    "select fingerprint,platform_id from private.advert_provider_events where provider_event_id=$1 for update",
    [e.id],
  );
  ensure(
    saved.fingerprint === e.fingerprint && saved.platform_id === platformId,
    409,
    "Advert event conflicts with its stored receipt.",
  );
  await db.query(
    `update private.advert_provider_events set
      webhook_received_at=case when $2='webhook' then coalesce(webhook_received_at,clock_timestamp()) else webhook_received_at end,
      api_recovered_at=case when $2='provider_api' then coalesce(api_recovered_at,clock_timestamp()) else api_recovered_at end where provider_event_id=$1`,
    [e.id, source],
  );
  return one(
    db,
    "select id,status,error from private.advert_provider_events where provider_event_id=$1",
    [e.id],
  );
}

// Dedicated signing secret and raw parser prevent booking/advert settlement crossover.
export function advertWebhookRoutes(app: Express) {
  app.post(
    "/api/webhooks/stripe-adverts",
    express.raw({ type: "application/json", limit: "256kb" }),
    async (req, res, next) => {
      try {
        ensure(
          process.env.APP_ENV === "local",
          503,
          "Advert sandbox receiver is local-only.",
        );
        const secret = process.env.STRIPE_ADVERT_WEBHOOK_SECRET || "";
        ensure(
          secret.startsWith("whsec_"),
          503,
          "Advert webhook verification is not configured.",
        );
        ensure(Buffer.isBuffer(req.body), 415, "JSON webhook body required.");
        res.json(
          await receiveAdvertEvent(
            req.body,
            req.get("stripe-signature") || "",
            secret,
            process.env.STRIPE_ACCOUNT_ID || "",
          ),
        );
      } catch (error) {
        next(error);
      }
    },
  );
}
