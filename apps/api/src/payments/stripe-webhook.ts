import {
  projectTransferObject,
  transferProviderEvents,
} from "./transfer-events.ts";
import Stripe from "stripe";
import { receiveAdvertEvent } from "./advert-webhook.ts";
import { createHash } from "node:crypto";
import type { Express } from "express";
import express from "express";
import { ensure, one, transaction, type DB } from "../db.ts";

const verifier = new Stripe("sk_test_offline_signature_verification_only");
export const supportedProviderEvents = new Set([
  ...transferProviderEvents,
  "payment_intent.succeeded",
  "payment_intent.payment_failed",
  "payment_intent.processing",
  "payment_intent.requires_action",
  "payment_intent.canceled",
  "refund.created",
  "refund.updated",
  "refund.failed",
  "charge.dispute.created",
  "charge.dispute.updated",
  "charge.dispute.closed",
  "charge.dispute.funds_withdrawn",
  "charge.dispute.funds_reinstated",
]);
export function verifyProviderEvent(
  raw: Buffer,
  signature: string,
  secret: string,
) {
  let event: Stripe.Event;
  try {
    event = verifier.webhooks.constructEvent(raw, signature, secret, 300);
  } catch {
    throw Object.assign(new Error("Invalid webhook signature or timestamp."), {
      status: 400,
    });
  }
  return projectProviderEvent(event);
}
// Only call after signed-webhook verification or authenticated server-side API retrieval.
export function projectProviderEvent(event: Stripe.Event) {
  ensure(
    event.livemode === false && !event.account,
    400,
    "Only platform sandbox events are accepted locally.",
  );
  ensure(
    typeof event.id === "string" &&
      event.id.startsWith("evt_") &&
      Number.isSafeInteger(event.created),
    400,
    "Invalid event envelope.",
  );
  const o = event.data?.object as any;
  ensure(o && typeof event.type === "string", 400, "Invalid provider event.");
  ensure(typeof o.id === "string", 400, "Invalid provider object.");
  ensure(
    o.livemode !== true,
    400,
    "Live provider objects are not accepted locally.",
  );
  // Discard card details, billing data, client secrets and arbitrary metadata.
  const legacyPayload = {
    ...(event.type.startsWith("charge.dispute.")
      ? {
          charge: typeof o.charge === "string" ? o.charge : o.charge?.id,
          evidence_due_by: o.evidence_details?.due_by ?? null,
        }
      : {}),
    id: o.id,
    status: o.status,
    amount: o.amount,
    amount_received: o.amount_received,
    currency: o.currency,
    payment_intent:
      typeof o.payment_intent === "string"
        ? o.payment_intent
        : o.payment_intent?.id,
  };
  const isDispute = event.type.startsWith("charge.dispute.");
  const isTransfer = transferProviderEvents.has(event.type);
  const managedTransfer =
    isTransfer && o.metadata?.pitchside_transfer_id !== undefined;
  const payload = {
    ...legacyPayload,
    ...(isTransfer
      ? {
          managed: managedTransfer,
          ...(managedTransfer ? projectTransferObject(o) : {}),
        }
      : {}),
    ...(isDispute && o.balance_transactions !== undefined
      ? {
          balance_transactions:
            Array.isArray(o.balance_transactions) &&
            o.balance_transactions.length <= 50
              ? o.balance_transactions.map((b: any) =>
                  b && typeof b === "object"
                    ? {
                        id: b.id,
                        object: b.object,
                        amount: b.amount,
                        fee: b.fee,
                        net: b.net,
                        currency: b.currency,
                        created: b.created,
                        type: b.type,
                        reporting_category: b.reporting_category,
                        status: b.status,
                        source:
                          typeof b.source === "string"
                            ? b.source
                            : b.source?.id,
                      }
                    : null,
                )
              : null,
        }
      : {}),
  };
  const fingerprintOf = (value: unknown) =>
    createHash("sha256")
      .update(
        JSON.stringify({
          type: event.type,
          created: event.created,
          payload: value,
        }),
      )
      .digest("hex");
  const fingerprint = fingerprintOf(payload);
  const isAdvert =
    event.type.startsWith("payment_intent.") &&
    Object.hasOwn(o.metadata || {}, "advert_order_id");
  return {
    id: event.id,
    type: event.type,
    created: event.created,
    payload,
    fingerprint,
    legacyFingerprint: fingerprintOf(legacyPayload),
    isDispute,
    isTransfer,
    managedTransfer,
    isAdvert,
    supported: supportedProviderEvents.has(event.type) && !isAdvert,
  };
}
export async function receiveProviderEvent(
  raw: Buffer,
  signature: string,
  secret: string,
  platformId = process.env.STRIPE_ACCOUNT_ID,
) {
  const e = verifyProviderEvent(raw, signature, secret);
  const knownAdvert =
    e.type.startsWith("payment_intent.") &&
    (await transaction((db) =>
      one(
        db,
        "select 1 from private.advert_payment_orders where provider_object_id=$1",
        [e.payload.id],
      ),
    ));
  if (e.isAdvert || knownAdvert)
    return receiveAdvertEvent(raw, signature, secret, platformId || "");
  await transaction((db) => storeProviderEvent(db, e, "webhook", platformId));
  return { received: true };
}
export async function storeProviderEvent(
  db: DB,
  e: ReturnType<typeof projectProviderEvent>,
  source: "webhook" | "provider_api",
  platformId = process.env.STRIPE_ACCOUNT_ID,
) {
  const boundPlatform =
    e.isTransfer && /^acct_[A-Za-z0-9_]+$/.test(platformId || "")
      ? platformId
      : null;
  ensure(
    !e.managedTransfer || boundPlatform,
    503,
    "Transfer event platform is not configured.",
  );
  const recordSource = () =>
    db.query(
      `update private.provider_events set
      webhook_received_at=case when $2='webhook' then coalesce(webhook_received_at,now()) else webhook_received_at end,
      api_recovered_at=case when $2='provider_api' then coalesce(api_recovered_at,now()) else api_recovered_at end where id=$1`,
      [e.id, source],
    );

  await db.query(
    "insert into private.provider_events(id,event_type,object_id,payment_intent_id,event_created,fingerprint,payload,status,processed_at,projection_version,first_source,webhook_received_at,api_recovered_at,platform_id) values($1,$2,$3,$4,$5,$6,$7,$8,case when $8='ignored' then now() else null end,$10,$9,case when $9='webhook' then now() else null end,case when $9='provider_api' then now() else null end,$11) on conflict(id) do nothing",
    [
      e.id,
      e.type,
      e.payload.id,
      e.type.startsWith("payment_intent.")
        ? e.payload.id
        : e.payload.payment_intent || null,
      e.created,
      e.fingerprint,
      e.payload,
      e.supported && (!e.isTransfer || e.managedTransfer)
        ? "pending"
        : "ignored",
      source,
      e.isTransfer ? 3 : 2,
      boundPlatform,
    ],
  );
  const saved = await one(
    db,
    "select fingerprint,projection_version,status,platform_id from private.provider_events where id=$1 for update",
    [e.id],
  );
  if (
    e.isTransfer &&
    saved?.projection_version < 3 &&
    saved.status === "ignored" &&
    saved.fingerprint === e.legacyFingerprint
  ) {
    await db.query(
      "update private.provider_events set payload=$2,fingerprint=$3,projection_version=3,platform_id=$4,status=$5,processed_at=case when $5='ignored' then now() else null end,attempts=0,next_attempt_at=now() where id=$1",
      [
        e.id,
        e.payload,
        e.fingerprint,
        boundPlatform,
        e.managedTransfer ? "pending" : "ignored",
      ],
    );
    await recordSource();
    return;
  }
  ensure(
    !e.isTransfer || saved?.platform_id === boundPlatform,
    409,
    "Provider event platform conflicts with its stored receipt.",
  );
  if (
    saved?.projection_version === 1 &&
    e.isDispute &&
    e.supported &&
    saved.fingerprint === e.legacyFingerprint
  ) {
    // Replays can enrich historical minimized receipts. Never erase a review
    // incident or silently unblock a previously quarantined event.
    await db.query(
      `update private.provider_events set payload=$2,fingerprint=$3,projection_version=2,
        status=case when status='review' then status else 'pending' end,
        processed_at=case when status='review' then processed_at else null end,
        attempts=case when status='review' then attempts else 0 end,
        next_attempt_at=now() where id=$1`,
      [e.id, e.payload, e.fingerprint],
    );
    await recordSource();
    return;
  }
  ensure(
    saved?.fingerprint === e.fingerprint,
    409,
    "Event identifier conflicts with the stored event.",
  );

  await recordSource();
}
// Mount before express.json: signature validation requires the exact raw bytes.
export function providerWebhookRoutes(app: Express) {
  app.post(
    "/api/webhooks/stripe",
    express.raw({ type: "application/json", limit: "256kb" }),
    async (req, res, next) => {
      try {
        const secret = process.env.STRIPE_WEBHOOK_SECRET || "";
        ensure(
          secret?.startsWith("whsec_"),
          503,
          "Webhook verification is not configured.",
        );
        ensure(Buffer.isBuffer(req.body), 415, "JSON webhook body required.");
        const signature = req.header("stripe-signature");
        ensure(signature, 400, "Webhook signature required.");
        res
          .status(200)
          .json(await receiveProviderEvent(req.body, signature, secret));
      } catch (error: any) {
        if (error.status === 400)
          res.status(400).json({ error: error.message });
        else next(error);
      }
    },
  );
}
