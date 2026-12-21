import {
  bankPayoutProviderEvents,
  storeBankPayoutHint,
} from "./bank-payout-events.ts";
import Stripe from "stripe";
import { createHash } from "node:crypto";
import express, { type Express } from "express";
import { ensure, one, transaction } from "../db.ts";
const verifier = new Stripe("sk_test_offline_connect_signature_only");
export async function receiveConnectEvent(
  raw: Buffer,
  signature: string,
  secret: string,
  platformId: string,
) {
  let e: Stripe.Event;
  try {
    e = verifier.webhooks.constructEvent(raw, signature, secret, 300);
  } catch {
    throw Object.assign(
      new Error("Invalid Connect webhook signature or timestamp."),
      { status: 400 },
    );
  }
  ensure(
    /^acct_[A-Za-z0-9_]+$/.test(platformId) &&
      e.livemode === false &&
      typeof e.account === "string" &&
      /^acct_[A-Za-z0-9_]+$/.test(e.account) &&
      e.account !== platformId,
    400,
    "Only connected sandbox events are accepted.",
  );
  ensure(
    /^evt_[A-Za-z0-9_]+$/.test(e.id) &&
      Number.isSafeInteger(e.created) &&
      e.created >= 0,
    400,
    "Invalid Connect event envelope.",
  );
  if (bankPayoutProviderEvents.has(e.type))
    return storeBankPayoutHint(e, platformId);
  const external = new Set<string>([
    "account.external_account.created",
    "account.external_account.updated",
    "account.external_account.deleted",
  ]).has(e.type);
  if (e.type !== "account.updated" && !external)
    return { received: true, ignored: true };
  const o = e.data?.object as any;
  ensure(
    external
      ? o &&
          ["bank_account", "card"].includes(o.object) &&
          typeof o.id === "string" &&
          /^(ba|card)_[A-Za-z0-9_]+$/.test(o.id) &&
          (o.account === undefined || o.account === e.account)
      : o?.object === "account" && o.id === e.account,
    400,
    "Connected account identity mismatch.",
  );
  // An authenticated change is only an invalidation hint. Never apply out-of-order payload state.
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify(
        external
          ? [platformId, e.account, e.created, e.type, o.id]
          : [platformId, e.account, e.created, e.type],
      ),
    )
    .digest("hex");
  await transaction(async (db) => {
    // Match profile -> account lock ordering of refresh/commit; the receipt is inserted afterwards.
    const hint = await one(
      db,
      "select id,user_id from private.connect_accounts where platform_id=$1 and account_id=$2",
      [platformId, e.account],
    );
    if (hint) {
      await db.query("select id from public.profiles where id=$1 for share", [
        hint.user_id,
      ]);
      await db.query(
        "select id from private.connect_accounts where id=$1 for update",
        [hint.id],
      );
    }
    const inserted = await one(
      db,
      "insert into private.connect_webhooks(id,platform_id,account_id,event_created,fingerprint) values($1,$2,$3,$4,$5) on conflict(id) do nothing returning id",
      [e.id, platformId, e.account, e.created, fingerprint],
    );
    const saved = await one(
      db,
      "select fingerprint from private.connect_webhooks where id=$1",
      [e.id],
    );
    ensure(
      saved?.fingerprint === fingerprint,
      409,
      "Connect event conflicts with its stored receipt.",
    );
    if (inserted && hint) {
      await db.query(
        "update private.connect_accounts set generation=generation+1,sync_attempts=0,next_sync_at=clock_timestamp(),sync_error=null where id=$1",
        [hint.id],
      );
      await db.query(
        "update private.connect_webhooks set applied_at=clock_timestamp() where id=$1",
        [e.id],
      );
    }
  });
  return { received: true };
}
export function connectWebhookRoutes(app: Express) {
  app.post(
    "/api/webhooks/stripe-connect",
    express.raw({ type: "application/json", limit: "256kb" }),
    async (req, res) => {
      const secret = process.env.STRIPE_CONNECT_WEBHOOK_SECRET || "";
      ensure(
        secret.startsWith("whsec_") &&
          /^acct_[A-Za-z0-9_]+$/.test(process.env.STRIPE_ACCOUNT_ID || ""),
        503,
        "Connect webhook verification is not configured.",
      );
      ensure(Buffer.isBuffer(req.body), 415, "JSON webhook body required.");
      const signature = req.header("stripe-signature");
      ensure(signature, 400, "Webhook signature required.");
      res.json(
        await receiveConnectEvent(
          req.body,
          signature,
          secret,
          process.env.STRIPE_ACCOUNT_ID!,
        ),
      );
    },
  );
}
