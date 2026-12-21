import Stripe from "stripe";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Express } from "express";
import { financeStaff, type User } from "../auth.ts";
import { AppError, ensure, one, transaction, type DB } from "../db.ts";
import { currentFinance } from "../finance-access.ts";
import { audit } from "../events.ts";
import { consumeRateLimit, rateLimitKey } from "../rate-limit.ts";
import {
  advertEventStatuses,
  projectAdvertEvent,
  storeAdvertEvent,
} from "./advert-webhook.ts";

export const advertRecoveryCommand = z
  .object({
    event_id: z
      .string()
      .regex(/^evt_[A-Za-z0-9_]+$/)
      .max(255),
    reason: z.string().trim().min(10).max(500),
  })
  .strict();
export interface AdvertRecoveryProvider {
  accountId: string;
  verifyAccount(): Promise<void>;
  retrieveEvent(id: string): Promise<Stripe.Event>;
}
export function advertRecoveryConfigured() {
  return (
    process.env.APP_ENV === "local" &&
    process.env.STRIPE_ADVERT_RECOVERY_ENABLED === "true" &&
    process.env.PAYMENT_PROVIDER === "stripe_test" &&
    !!process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_") &&
    /^acct_[A-Za-z0-9_]+$/.test(process.env.STRIPE_ACCOUNT_ID || "")
  );
}
export class StripeAdvertRecoveryProvider implements AdvertRecoveryProvider {
  readonly accountId: string;
  private client: Stripe;
  constructor(httpClient?: ReturnType<typeof Stripe.createFetchHttpClient>) {
    ensure(
      advertRecoveryConfigured(),
      503,
      "Advert event recovery is not configured.",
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
}
async function authority(db: DB, u: User) {
  ensure(u.auth_session_id, 403, "A current finance session is required.");
  await currentFinance(db, u, true);
}
async function order(db: DB, id: string) {
  const a = await one(
    db,
    "select * from private.advert_payment_orders where id=$1 for share",
    [id],
  );
  ensure(a, 404, "Advert payment not found.");
  ensure(
    a.provider_object_id,
    409,
    "The provider payment is not bound. Reconcile its original creation before importing events.",
  );
  return a;
}
// This imports an immutable provider event. It never creates a charge, binds an
// unknown intent, requeues a held event, or clears an existing financial hold.
export async function recoverAdvertEvent(
  u: User,
  id: string,
  input: unknown,
  provider?: AdvertRecoveryProvider,
) {
  z.uuid().parse(id);
  const v = advertRecoveryCommand.parse(input),
    attempt = randomUUID();
  const initial = await transaction(async (db) => {
    const a = await order(db, id);
    await authority(db, u);
    return a;
  });
  const source = provider || new StripeAdvertRecoveryProvider();
  ensure(
    source.accountId === initial.platform_id,
    409,
    "Recovery provider account does not match this payment.",
  );
  // Persist the account-bound budget before any external read. The endpoint's
  // generic IP budget alone does not protect a provider account from many tabs.
  await transaction(async (db) => {
    const a = await order(db, id);
    await authority(db, u);
    ensure(
      a.platform_id === source.accountId,
      409,
      "Recovery provider account changed.",
    );
    const budget = await consumeRateLimit(
      db,
      rateLimitKey(process.env.RATE_LIMIT_SECRET!, "advert-recovery:v1", u.id),
      10,
      60,
    );
    ensure(
      budget.allowed,
      429,
      "Too many recovery requests. Try again in a minute.",
    );
    await audit(db, u.id, "advert.recovery_requested", id, {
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
      "Provider account verification failed. No event was imported.",
    );
  }
  // Account verification can wait on the network; don't retrieve private event
  // data for an operator whose permission/session was revoked during that wait.
  await transaction((db) => authority(db, u));
  let raw: Stripe.Event;
  try {
    raw = await source.retrieveEvent(v.event_id);
  } catch {
    throw new AppError(
      503,
      "Provider event retrieval failed. No event was imported.",
    );
  }
  const e = projectAdvertEvent(raw);
  ensure(
    e.id === v.event_id && e.supported,
    409,
    "Provider returned a different or unsupported event.",
  );
  const p = e.payload;
  ensure(
    e.managed &&
      p.id === initial.provider_object_id &&
      p.advert_order_id === id &&
      p.job_id === initial.job_id &&
      p.amount === initial.amount &&
      p.currency === initial.currency &&
      p.status === advertEventStatuses[e.type] &&
      (e.type !== "payment_intent.succeeded" ||
        p.amount_received === initial.amount),
    409,
    "Provider event does not match the immutable advert payment.",
  );
  return transaction(async (db) => {
    // Match the worker's event -> order lock order. Any authority failure rolls
    // back this provisional insert/provenance update and the completion audit.
    const receipt = await storeAdvertEvent(
      db,
      e,
      source.accountId,
      "provider_api",
    );
    const a = await order(db, id);
    await authority(db, u);
    ensure(
      a.provider_object_id === p.id && a.platform_id === source.accountId,
      409,
      "Advert payment binding changed.",
    );
    await audit(db, u.id, "advert.recovery_received", id, {
      attempt_id: attempt,
      event_id: e.id,
      receipt_id: receipt.id,
      status: receipt.status,
    });
    return {
      receipt_id: receipt.id,
      status: receipt.status,
      message:
        receipt.status === "pending"
          ? "Verified event received. Payment processing is queued; refresh to see its outcome."
          : "Verified event already recorded. Its processing status and any review hold are unchanged.",
    };
  });
}
export function advertRecoveryRoutes(
  app: Express,
  provider?: AdvertRecoveryProvider,
) {
  app.post(
    "/api/v1/admin/advert-payments/:id/recover-event",
    async (req, res) => {
      const u = financeStaff(req);
      res.setHeader("Cache-Control", "no-store");
      res.json(
        await recoverAdvertEvent(
          { ...u, auth_session_id: req.authSessionId },
          z.uuid().parse(req.params.id),
          req.body,
          provider,
        ),
      );
    },
  );
}
