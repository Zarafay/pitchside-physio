import Stripe from "stripe";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Express } from "express";
import { financeStaff, type User } from "../auth.ts";
import { currentFinance } from "../finance-access.ts";
import { AppError, ensure, one, transaction, type DB } from "../db.ts";
import { audit } from "../events.ts";
import { consumeRateLimit, rateLimitKey } from "../rate-limit.ts";
import {
  advertRefundCreationProof,
  projectAdvertRefundEvent,
  storeAdvertRefundEvent,
} from "./advert-refund-events.ts";
const command = z
  .object({
    event_id: z
      .string()
      .regex(/^evt_[A-Za-z0-9_]+$/)
      .max(255),
    reason: z.string().trim().min(10).max(500),
  })
  .strict();
export interface AdvertRefundRecoveryProvider {
  accountId: string;
  verifyAccount(): Promise<void>;
  retrieveEvent(id: string): Promise<Stripe.Event>;
}
export function advertRefundRecoveryConfigured() {
  return (
    process.env.APP_ENV === "local" &&
    process.env.STRIPE_ADVERT_REFUND_RECOVERY_ENABLED === "true" &&
    process.env.PAYMENT_PROVIDER === "stripe_test" &&
    !!process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_") &&
    /^acct_[A-Za-z0-9_]+$/.test(process.env.STRIPE_ACCOUNT_ID || "")
  );
}
export class StripeAdvertRefundRecoveryProvider implements AdvertRefundRecoveryProvider {
  readonly accountId: string;
  private client: Stripe;
  constructor(httpClient?: ReturnType<typeof Stripe.createFetchHttpClient>) {
    ensure(
      advertRefundRecoveryConfigured(),
      503,
      "Advert refund event recovery is not configured.",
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
async function instruction(db: DB, order: string, id: string) {
  const r = await one(
    db,
    `select r.*,x.provider_refund_id,x.first_started_at,x.status execution_status
    from private.advert_refund_instructions r join private.advert_refund_executions x on x.instruction_id=r.id
    where r.order_id=$1 and r.id=$2 for share of r,x`,
    [order, id],
  );
  ensure(r, 404, "Refund execution not found.");
  return r;
}
type EventProjection = NonNullable<ReturnType<typeof projectAdvertRefundEvent>>;
function verifyEvent(e: EventProjection, r: any) {
  const p = e.payload,
    start = new Date(r.first_started_at).getTime() / 1000;
  ensure(
    e.managed &&
      p.metadata.advert_refund_instruction_id === r.id &&
      p.metadata.advert_order_id === r.order_id &&
      p.payment_intent === r.object_id &&
      p.amount === r.amount &&
      p.currency === r.currency &&
      !!p.status &&
      p.created !== null &&
      p.created >= start - 300 &&
      p.created <= Date.now() / 1000 + 300 &&
      e.created >= start - 300 &&
      e.created <= Date.now() / 1000 + 300 &&
      (!r.provider_refund_id || p.id === r.provider_refund_id) &&
      (e.type !== "refund.failed" || p.status === "failed"),
    409,
    "Provider event does not match the original refund instruction.",
  );
  if (!r.provider_refund_id || e.type === "refund.created")
    ensure(
      advertRefundCreationProof(
        {
          event_type: e.type,
          event_created: e.created,
          request_id: e.request_id,
          idempotency_key: e.idempotency_key,
          payload: p,
        },
        r.id,
        r.first_started_at,
      ),
      409,
      "The original refund.created event and matching request proof are required. Metadata alone cannot recover a refund mapping.",
    );
}
/** Authenticated GET-only import. Processing uses the existing durable inbox;
 * this command cannot issue another refund, requeue reviews, or clear holds. */
export async function recoverAdvertRefundEvent(
  u: User,
  order: string,
  id: string,
  input: unknown,
  provider?: AdvertRefundRecoveryProvider,
) {
  z.uuid().parse(order);
  z.uuid().parse(id);
  const v = command.parse(input),
    attempt = randomUUID();
  const initial = await transaction(async (db) => {
    const r = await instruction(db, order, id);
    await authority(db, u);
    return r;
  });
  const source = provider || new StripeAdvertRefundRecoveryProvider();
  ensure(
    source.accountId === initial.platform_id,
    409,
    "Recovery account does not match this refund.",
  );
  await transaction(async (db) => {
    const r = await instruction(db, order, id);
    await authority(db, u);
    ensure(
      r.platform_id === source.accountId,
      409,
      "Refund provider account changed.",
    );
    const budget = await consumeRateLimit(
      db,
      rateLimitKey(
        process.env.RATE_LIMIT_SECRET!,
        "advert-refund-recovery:v1",
        u.id,
      ),
      10,
      60,
    );
    ensure(
      budget.allowed,
      429,
      "Too many refund recovery requests. Try again in a minute.",
    );
    await audit(db, u.id, "advert.refund_recovery_requested", order, {
      attempt_id: attempt,
      instruction_id: id,
      event_id: v.event_id,
      reason: v.reason,
    });
  });
  try {
    await source.verifyAccount();
  } catch {
    throw new AppError(
      503,
      "Provider account verification failed. No refund event was imported.",
    );
  }
  await transaction((db) => authority(db, u));
  let raw: Stripe.Event;
  try {
    raw = await source.retrieveEvent(v.event_id);
  } catch {
    throw new AppError(
      503,
      "Refund event could not be retrieved. No evidence was imported; do not start a replacement refund.",
    );
  }
  // Check authority before exposing either private event data or its validity.
  await transaction((db) => authority(db, u));
  const e = projectAdvertRefundEvent(raw, source.accountId);
  ensure(
    e && e.id === v.event_id,
    409,
    "Provider returned a different or unsupported refund event.",
  );
  verifyEvent(e, initial);
  return transaction(async (db) => {
    // Event first matches worker ordering. Revocation/binding checks below roll
    // back the provisional receipt/provenance together with its completion audit.
    const receipt = await storeAdvertRefundEvent(
      db,
      e,
      source.accountId,
      "provider_api",
    );
    const r = await instruction(db, order, id);
    await authority(db, u);
    ensure(
      r.platform_id === source.accountId,
      409,
      "Refund provider account changed.",
    );
    verifyEvent(e, r);
    await audit(db, u.id, "advert.refund_recovery_received", order, {
      attempt_id: attempt,
      instruction_id: id,
      event_id: e.id,
      receipt_id: receipt.id,
      status: receipt.status,
    });
    return {
      receipt_id: receipt.id,
      status: receipt.status,
      message:
        receipt.status === "pending"
          ? "Verified refund event received. Processing is queued; refresh to see its outcome. No new refund was sent."
          : "Verified refund event already recorded. Existing processing status and review holds are unchanged. No new refund was sent.",
    };
  });
}
export function advertRefundRecoveryRoutes(
  app: Express,
  provider?: AdvertRefundRecoveryProvider,
) {
  app.post(
    "/api/v1/admin/advert-payments/:id/refund-instructions/:instruction/recover-event",
    async (req, res) => {
      const u = financeStaff(req);
      res.setHeader("Cache-Control", "no-store");
      res.json(
        await recoverAdvertRefundEvent(
          { ...u, auth_session_id: req.authSessionId },
          z.uuid().parse(req.params.id),
          z.uuid().parse(req.params.instruction),
          req.body,
          provider,
        ),
      );
    },
  );
}
