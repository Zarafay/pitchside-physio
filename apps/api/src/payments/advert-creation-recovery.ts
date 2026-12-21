import Stripe from "stripe";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { Express } from "express";
import { financeStaff, type User } from "../auth.ts";
import { currentFinance } from "../finance-access.ts";
import { AppError, ensure, one, transaction, type DB } from "../db.ts";
import { getJob } from "../domain.ts";
import { admins, audit, emit } from "../events.ts";
import { consumeRateLimit, rateLimitKey } from "../rate-limit.ts";

const command = z
  .object({
    event_id: z
      .string()
      .regex(/^evt_[A-Za-z0-9_]+$/)
      .max(255),
    reason: z.string().trim().min(10).max(500),
  })
  .strict();
export interface AdvertCreationProvider {
  accountId: string;
  verifyAccount(): Promise<void>;
  retrieveEvent(id: string): Promise<Stripe.Event>;
  retrieveIntent(id: string): Promise<Stripe.PaymentIntent>;
}
export function advertCreationRecoveryConfigured() {
  return (
    process.env.APP_ENV === "local" &&
    process.env.STRIPE_ADVERT_CREATION_RECOVERY_ENABLED === "true" &&
    process.env.PAYMENT_PROVIDER === "stripe_test" &&
    !!process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_") &&
    /^acct_[A-Za-z0-9_]+$/.test(process.env.STRIPE_ACCOUNT_ID || "")
  );
}
export class StripeAdvertCreationProvider implements AdvertCreationProvider {
  readonly accountId: string;
  private client: Stripe;
  constructor(httpClient?: ReturnType<typeof Stripe.createFetchHttpClient>) {
    ensure(
      advertCreationRecoveryConfigured(),
      503,
      "Advert creation recovery is not configured.",
    );
    this.accountId = process.env.STRIPE_ACCOUNT_ID!;
    this.client = new Stripe(process.env.STRIPE_SECRET_KEY!, {
      timeout: 10000,
      maxNetworkRetries: 0,
      ...(httpClient ? { httpClient } : {}),
    });
  }
  async verifyAccount() {
    ensure(
      (await this.client.accounts.retrieveCurrent()).id === this.accountId,
      409,
      "Provider account mismatch.",
    );
  }
  retrieveEvent(id: string) {
    return this.client.events.retrieve(id);
  }
  retrieveIntent(id: string) {
    return this.client.paymentIntents.retrieve(id);
  }
}
async function authority(db: DB, u: User) {
  ensure(u.auth_session_id, 403, "A current finance session is required.");
  await currentFinance(db, u, true);
}
async function readOrder(db: DB, id: string) {
  const a = await one(
    db,
    "select *,lease_until>clock_timestamp() leased from private.advert_payment_orders where id=$1 for share",
    [id],
  );
  ensure(a, 404, "Advert payment not found.");
  return a;
}
function available(a: any) {
  ensure(
    a.create_started_at &&
      !a.captured_at &&
      !a.published_at &&
      !a.leased &&
      ["creating", "pending", "review_required"].includes(a.status),
    409,
    "The original creation is not available for reconciliation. Wait for active checkout work to finish.",
  );
}
function matches(p: any, a: any) {
  return (
    p?.object === "payment_intent" &&
    p.livemode === false &&
    /^pi_[A-Za-z0-9_]+$/.test(p.id) &&
    p.amount === a.amount &&
    p.currency === a.currency &&
    p.metadata?.advert_order_id === a.id &&
    p.metadata?.job_id === a.job_id &&
    [
      "requires_payment_method",
      "requires_confirmation",
      "requires_action",
      "processing",
      "succeeded",
      "canceled",
    ].includes(p.status)
  );
}
function creationEvidence(e: Stripe.Event, a: any, accountId: string) {
  const p = e.data?.object as any,
    req = e.request as any,
    start = Math.floor(new Date(a.create_started_at).getTime() / 1000);
  ensure(
    e.type === "payment_intent.created" &&
      e.livemode === false &&
      !e.account &&
      (!e.context || e.context === accountId) &&
      Number.isSafeInteger(e.created) &&
      e.created >= start - 300 &&
      e.created <= start + 23 * 3600 + 300 &&
      matches(p, a) &&
      req &&
      typeof req === "object" &&
      /^req_[A-Za-z0-9_]+$/.test(req.id) &&
      req.idempotency_key === `pitchside:advert-intent:${a.id}`,
    409,
    "Creation evidence does not prove this original advert instruction. Metadata alone is insufficient.",
  );
  const minimized = {
    event_id: e.id,
    created: e.created,
    request_id: req.id,
    idempotency_key: req.idempotency_key,
    object_id: p.id,
    order_id: a.id,
    job_id: a.job_id,
    amount: p.amount,
    currency: p.currency,
    status: p.status,
  };
  return {
    objectId: p.id,
    requestId: req.id,
    fingerprint: createHash("sha256")
      .update(JSON.stringify(minimized))
      .digest("hex"),
  };
}
const result = (receipt: any) => ({
  receipt_id: receipt.id,
  order_id: receipt.order_id,
  provider_object_id: receipt.object_id,
  message:
    "Original payment mapping recovered. No new payment was created or confirmed. Existing review holds remain; review provider events separately.",
});

/** Read-only provider reconciliation. A trusted creation event must prove the
 * original idempotency key; neither current metadata nor a client PI ID can bind.
 * It does not publish, confirm, requeue held events or clear financial holds. */
export async function reconcileAdvertCreation(
  u: User,
  id: string,
  input: unknown,
  provider?: AdvertCreationProvider,
) {
  z.uuid().parse(id);
  const v = command.parse(input),
    attempt = randomUUID();
  const initial = await transaction(async (db) => {
    const a = await readOrder(db, id);
    await authority(db, u);
    const existing = await one(
      db,
      "select * from private.advert_creation_reconciliations where order_id=$1",
      [id],
    );
    if (existing) {
      ensure(
        existing.provider_event_id === v.event_id,
        409,
        "A different creation receipt is already recorded.",
      );
      return { a, existing };
    }
    ensure(
      !a.provider_object_id,
      409,
      "This payment is already bound. Use event recovery for its existing mapping.",
    );
    available(a);
    return { a, existing: null };
  });
  if (initial.existing) return result(initial.existing);
  const source = provider || new StripeAdvertCreationProvider();
  ensure(
    source.accountId === initial.a.platform_id,
    409,
    "Recovery account does not match this payment.",
  );
  await transaction(async (db) => {
    const a = await readOrder(db, id);
    await authority(db, u);
    available(a);
    const budget = await consumeRateLimit(
      db,
      rateLimitKey(
        process.env.RATE_LIMIT_SECRET!,
        "advert-creation-recovery:v1",
        u.id,
      ),
      10,
      60,
    );
    ensure(
      budget.allowed,
      429,
      "Too many creation recovery requests. Try again in a minute.",
    );
    await audit(db, u.id, "advert.creation_recovery_requested", id, {
      attempt_id: attempt,
      event_id: v.event_id,
      reason: v.reason,
    });
  });
  try {
    await source.verifyAccount();
  } catch {
    throw new AppError(
      503,
      "Provider account verification failed. No mapping was changed.",
    );
  }
  await transaction((db) => authority(db, u));
  let e: Stripe.Event;
  try {
    e = await source.retrieveEvent(v.event_id);
  } catch {
    throw new AppError(
      503,
      "Creation event could not be retrieved. No mapping was changed.",
    );
  }
  ensure(
    e?.id === v.event_id,
    409,
    "Provider returned a different creation event.",
  );
  const proof = creationEvidence(e, initial.a, source.accountId);
  await transaction((db) => authority(db, u));
  let intent: Stripe.PaymentIntent;
  try {
    intent = await source.retrieveIntent(proof.objectId);
  } catch {
    throw new AppError(
      503,
      "Original payment could not be retrieved. No mapping was changed.",
    );
  }
  ensure(
    matches(intent, initial.a) && intent.id === proof.objectId,
    409,
    "Current provider payment does not match the original creation evidence.",
  );
  return transaction(async (db) => {
    // Same organisation -> job -> order order as preparation and settlement.
    await getJob(db, initial.a.job_id, true);
    const a = await one(
      db,
      "select *,lease_until>clock_timestamp() leased from private.advert_payment_orders where id=$1 for update",
      [id],
    );
    await authority(db, u);
    ensure(
      a && a.platform_id === source.accountId,
      409,
      "Advert payment changed.",
    );
    const existing = await one(
      db,
      "select * from private.advert_creation_reconciliations where order_id=$1",
      [id],
    );
    if (existing) {
      ensure(
        existing.provider_event_id === v.event_id &&
          existing.object_id === proof.objectId &&
          existing.fingerprint === proof.fingerprint,
        409,
        "Creation receipt conflicts with existing evidence.",
      );
      return result(existing);
    }
    available(a);
    ensure(
      !a.provider_object_id || a.provider_object_id === proof.objectId,
      409,
      "Advert payment mapping changed.",
    );
    creationEvidence(e, a, source.accountId);
    await db.query(
      "update private.advert_payment_orders set provider_object_id=$2,provider_status=$3,status=case when status='creating' then 'pending' else status end,updated_at=clock_timestamp() where id=$1",
      [id, proof.objectId, intent.status],
    );
    const receipt = await one(
      db,
      "insert into private.advert_creation_reconciliations(order_id,platform_id,object_id,provider_event_id,provider_request_id,event_created,fingerprint,actor_id,auth_session_id,reason) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning *",
      [
        id,
        source.accountId,
        proof.objectId,
        e.id,
        proof.requestId,
        e.created,
        proof.fingerprint,
        u.id,
        u.auth_session_id,
        v.reason,
      ],
    );
    await audit(db, u.id, "advert.creation_reconciled", id, {
      attempt_id: attempt,
      receipt_id: receipt.id,
      event_id: e.id,
    });
    await emit(
      db,
      "finance.advert_creation_reconciled",
      "advert_creation_reconciliation",
      receipt.id,
      u.id,
      await admins(db, "finance"),
      { advert_order_id: id },
    );
    return result(receipt);
  });
}
export function advertCreationRecoveryRoutes(
  app: Express,
  provider?: AdvertCreationProvider,
) {
  app.post(
    "/api/v1/admin/advert-payments/:id/reconcile-creation",
    async (req, res) => {
      const u = financeStaff(req);
      res.setHeader("Cache-Control", "no-store");
      res.json(
        await reconcileAdvertCreation(
          { ...u, auth_session_id: req.authSessionId },
          z.uuid().parse(req.params.id),
          req.body,
          provider,
        ),
      );
    },
  );
}
