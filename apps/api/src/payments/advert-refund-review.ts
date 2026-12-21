import Stripe from "stripe";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Express } from "express";
import { financeStaff, type User } from "../auth.ts";
import { AppError, ensure, one, rows, transaction, type DB } from "../db.ts";
import { currentFinance } from "../finance-access.ts";
import { getJob } from "../domain.ts";
import { audit, emit, admins } from "../events.ts";
import { consumeRateLimit, rateLimitKey } from "../rate-limit.ts";
import {
  projectAdvertRefundEvent,
  advertRefundCreationProof,
} from "./advert-refund-events.ts";
import { applyAdvertRefundObservation } from "./advert-refund-execution.ts";

const command = z
  .object({
    command_id: z.uuid(),
    expected_revision: z.number().int().positive(),
    event_id: z
      .string()
      .regex(/^evt_[A-Za-z0-9_]+$/)
      .max(255),
    reason: z.string().trim().min(10).max(500),
  })
  .strict();
const hash = (v: unknown) =>
  createHash("sha256").update(JSON.stringify(v)).digest("hex");
export interface AdvertRefundReviewProvider {
  accountId: string;
  verifyAccount(): Promise<void>;
  retrieveEvent(id: string): Promise<Stripe.Event>;
  retrieveRefund(id: string): Promise<unknown>;
}
export function advertRefundReviewConfigured() {
  return (
    process.env.APP_ENV === "local" &&
    process.env.PAYMENT_PROVIDER === "stripe_test" &&
    process.env.STRIPE_ADVERT_REFUND_REVIEW_ENABLED === "true" &&
    !!process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_") &&
    /^acct_[A-Za-z0-9_]+$/.test(process.env.STRIPE_ACCOUNT_ID || "")
  );
}
export class StripeAdvertRefundReviewProvider implements AdvertRefundReviewProvider {
  readonly accountId: string;
  private client: Stripe;
  constructor(httpClient?: ReturnType<typeof Stripe.createFetchHttpClient>) {
    ensure(
      advertRefundReviewConfigured(),
      503,
      "Refund review resolution is not configured.",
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
  retrieveRefund(id: string) {
    return this.client.refunds.retrieve(id);
  }
}
async function authority(db: DB, u: User) {
  ensure(u.auth_session_id, 403, "A current finance session is required.");
  await currentFinance(db, u, true);
}
async function instruction(db: DB, order: string, id: string) {
  const r = await one(
    db,
    `select r.*,x.revision execution_revision,x.status execution_status,x.hold_reason,x.provider_refund_id,x.ledger_id,x.first_started_at,x.claim_token,x.lease_until,
    x.lease_until>clock_timestamp() leased from private.advert_refund_instructions r join private.advert_refund_executions x on x.instruction_id=r.id where r.id=$1 and r.order_id=$2`,
    [id, order],
  );
  ensure(r, 404, "Refund execution not found.");
  return r;
}
async function evidence(db: DB, r: any, eventId: string) {
  const selected = await one(
    db,
    "select * from private.advert_refund_events where provider_event_id=$1 and platform_id=$2",
    [eventId, r.platform_id],
  );
  ensure(
    selected,
    409,
    "Recover the original matching refund event before resolving.",
  );
  const events = await rows(
    db,
    "select * from private.advert_refund_events where platform_id=$1 and (instruction_id=$2 or object_id=$3) order by id limit 101",
    [r.platform_id, r.id, selected.object_id],
  );
  ensure(
    events.length <= 100,
    409,
    "This refund needs an extended evidence review.",
  );
  return { selected, events };
}
function snapshot(events: any[]) {
  return events.map((e) => ({
    id: e.id,
    status: e.status,
    error: e.error,
    attempts: e.attempts,
    observation_id: e.observation_id,
    fingerprint: e.fingerprint,
  }));
}
function eligible(r: any, e: any, events: any[], revision: number) {
  ensure(
    r.status === "queued" && !r.leased && r.execution_revision === revision,
    409,
    "Refund changed or is being processed. Refresh before resolving.",
  );
  ensure(
    r.execution_status === "review" ||
      events.some((v) => v.status === "review"),
    409,
    "This refund has no review hold to resolve.",
  );
  const start = new Date(r.first_started_at).getTime() / 1000;
  ensure(
    e.status !== "ignored" &&
      events.every(
        (v) =>
          v.platform_id === r.platform_id &&
          v.object_id === e.object_id &&
          v.intent_id === r.object_id &&
          v.instruction_id === r.id &&
          v.order_id === r.order_id &&
          v.payload.id === e.object_id &&
          v.payload.payment_intent === r.object_id &&
          v.payload.amount === r.amount &&
          v.payload.currency === r.currency &&
          v.payload.metadata?.advert_refund_instruction_id === r.id &&
          v.payload.metadata?.advert_order_id === r.order_id &&
          [
            "pending",
            "requires_action",
            "succeeded",
            "failed",
            "canceled",
          ].includes(v.payload.status) &&
          v.payload.created === e.payload.created &&
          v.payload.created >= start - 300 &&
          v.payload.created <= Date.now() / 1000 + 300 &&
          Number(v.event_created) <= Number(e.event_created) &&
          Number(v.event_created) >= start - 300 &&
          Number(v.event_created) <= Date.now() / 1000 + 300 &&
          (v.event_type !== "refund.failed" || v.payload.status === "failed"),
      ),
    409,
    "Conflicting identity, amount or newer evidence needs separate investigation. Recover the current matching event first.",
  );
  ensure(
    !r.provider_refund_id || r.provider_refund_id === e.object_id,
    409,
    "Refund mapping changed.",
  );
  if (!r.provider_refund_id)
    ensure(
      advertRefundCreationProof(e, r.id, r.first_started_at),
      409,
      "The original refund.created event with matching request proof is required.",
    );
  ensure(
    !r.ledger_id || e.payload.status === "succeeded",
    409,
    "A recorded successful refund cannot be erased by another provider state.",
  );
  ensure(
    !["succeeded", "failed", "canceled"].includes(r.execution_status) ||
      r.execution_status === e.payload.status,
    409,
    "The selected event would reverse a terminal refund state.",
  );
}
const response = (r: any) => ({
  receipt_id: r.id,
  order_id: r.order_id,
  instruction_id: r.instruction_id,
  outcome: r.outcome,
  message:
    "Verified refund evidence was reconciled. No new refund was sent. Refresh to check the current status and any remaining holds.",
});

export async function resolveAdvertRefundReview(
  u: User,
  order: string,
  id: string,
  input: unknown,
  provider?: AdvertRefundReviewProvider,
) {
  z.uuid().parse(order);
  z.uuid().parse(id);
  const v = command.parse(input),
    requestHash = hash({ order, id, ...v });
  const replay = (p: any) => {
    ensure(
      p.order_id === order &&
        p.instruction_id === id &&
        p.actor_id === u.id &&
        p.request_fingerprint === requestHash,
      409,
      "Review command was already used with different details.",
    );
    return response(p);
  };
  const initial = await transaction(async (db) => {
    await authority(db, u);
    const prior = await one(
      db,
      "select * from private.advert_refund_review_resolutions where command_id=$1",
      [v.command_id],
    );
    if (prior) return { prior };
    const r = await instruction(db, order, id),
      { selected, events } = await evidence(db, r, v.event_id);
    eligible(r, selected, events, v.expected_revision);
    return { r, selected, events };
  });
  if (initial.prior) return replay(initial.prior);
  const { r, selected, events } = initial as {
    r: any;
    selected: any;
    events: any[];
  };
  const source = provider || new StripeAdvertRefundReviewProvider();
  ensure(
    source.accountId === r.platform_id,
    409,
    "Provider account does not match this refund.",
  );
  await transaction(async (db) => {
    await authority(db, u);
    const b = await consumeRateLimit(
      db,
      rateLimitKey(
        process.env.RATE_LIMIT_SECRET!,
        "advert-refund-review:v1",
        u.id,
      ),
      10,
      60,
    );
    ensure(b.allowed, 429, "Too many review requests. Try again in a minute.");
    await audit(db, u.id, "advert.refund_review_requested", order, {
      instruction_id: id,
      command_id: v.command_id,
      event_id: v.event_id,
      reason: v.reason,
    });
  });
  try {
    await source.verifyAccount();
  } catch {
    throw new AppError(
      503,
      "Provider account verification failed. The refund hold is unchanged.",
    );
  }
  await transaction((db) => authority(db, u));
  let raw: Stripe.Event;
  try {
    raw = await source.retrieveEvent(v.event_id);
  } catch {
    throw new AppError(
      503,
      "Provider event could not be retrieved. The refund hold is unchanged.",
    );
  }
  const projection = projectAdvertRefundEvent(raw, r.platform_id);
  ensure(
    projection?.id === v.event_id &&
      projection.fingerprint === selected.fingerprint,
    409,
    "Provider event differs from its immutable receipt.",
  );
  await transaction((db) => authority(db, u));
  let current: unknown;
  try {
    current = await source.retrieveRefund(selected.object_id);
  } catch {
    throw new AppError(
      503,
      "Current refund could not be retrieved. The refund hold is unchanged.",
    );
  }
  // Reuse the minimized refund projection, not mutable provider metadata alone.
  const currentProjection = projectAdvertRefundEvent(
    { ...raw, data: { object: current } } as Stripe.Event,
    r.platform_id,
  );
  ensure(
    currentProjection &&
      hash(currentProjection.payload) === hash(projection.payload),
    409,
    "Current refund differs from the selected event. Recover its current event before resolving.",
  );
  return transaction(async (db) => {
    await db.query(
      "select pg_advisory_xact_lock(hashtextextended('advert_refund_review:'||$1,0))",
      [v.command_id],
    );
    await rows(
      db,
      "select id from private.advert_refund_events where id=any($1::uuid[]) order by id for update",
      [events.map((e) => e.id)],
    );
    await getJob(db, r.job_id, true);
    await db.query(
      "select id from private.advert_payment_orders where id=$1 for update",
      [order],
    );
    await db.query(
      "select id from private.advert_refund_instructions where id=$1 for update",
      [id],
    );
    await db.query(
      "select instruction_id from private.advert_refund_executions where instruction_id=$1 for update",
      [id],
    );
    await authority(db, u);
    const prior = await one(
      db,
      "select * from private.advert_refund_review_resolutions where command_id=$1",
      [v.command_id],
    );
    if (prior) return replay(prior);
    const latest = await instruction(db, order, id),
      fresh = await evidence(db, latest, v.event_id);
    eligible(latest, fresh.selected, fresh.events, v.expected_revision);
    ensure(
      hash(snapshot(fresh.events)) === hash(snapshot(events)),
      409,
      "Refund evidence changed during verification. Refresh before resolving.",
    );
    const receipt = await one(
      db,
      `insert into private.advert_refund_review_resolutions(command_id,order_id,instruction_id,event_id,prior_revision,request_fingerprint,provider_payload,reviewed_events,outcome,actor_id,auth_session_id,reason)
      values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) returning *`,
      [
        v.command_id,
        order,
        id,
        selected.id,
        v.expected_revision,
        requestHash,
        projection.payload,
        JSON.stringify(snapshot(events)),
        projection.payload.status,
        u.id,
        u.auth_session_id,
        v.reason,
      ],
    );
    const applied = await applyAdvertRefundObservation(
      db,
      order,
      id,
      { event_id: selected.id },
      r.platform_id,
      projection.payload,
    );
    ensure(
      applied.valid &&
        applied.result.status === receipt.outcome &&
        !applied.result.review_reason,
      409,
      "Verified settlement remains held. No review changes were committed.",
    );
    await db.query(
      "update private.advert_refund_events set status='processed',error=null,processed_at=clock_timestamp(),observation_id=$2 where id=$1",
      [selected.id, applied.observation_id],
    );
    await audit(db, u.id, "advert.refund_review_resolved", order, {
      receipt_id: receipt.id,
      instruction_id: id,
      outcome: receipt.outcome,
    });
    await emit(
      db,
      "finance.advert_refund_review_resolved",
      "advert_refund_review_resolution",
      receipt.id,
      u.id,
      await admins(db, "finance"),
      { advert_order_id: order },
    );
    return response(receipt);
  });
}
export function advertRefundReviewRoutes(
  app: Express,
  provider?: AdvertRefundReviewProvider,
) {
  app.post(
    "/api/v1/admin/advert-payments/:id/refund-instructions/:instruction/resolve-review",
    async (req, res) => {
      const u = financeStaff(req);
      res.setHeader("Cache-Control", "no-store");
      res.json(
        await resolveAdvertRefundReview(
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
