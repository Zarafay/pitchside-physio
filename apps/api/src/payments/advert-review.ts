import Stripe from "stripe";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Express } from "express";
import { financeStaff, type User } from "../auth.ts";
import { AppError, ensure, one, rows, transaction, type DB } from "../db.ts";
import { currentFinance } from "../finance-access.ts";
import { getJob } from "../domain.ts";
import { admins, audit, emit } from "../events.ts";
import { consumeRateLimit, rateLimitKey } from "../rate-limit.ts";
import { advertEventStatuses, projectAdvertEvent } from "./advert-webhook.ts";
import { settleAdvertEvent } from "./advert-events.ts";
import type { AdvertCreationProvider } from "./advert-creation-recovery.ts";

const command = z
  .object({
    command_id: z.uuid(),
    expected_revision: z.number().int().nonnegative(),
    event_id: z
      .string()
      .regex(/^evt_[A-Za-z0-9_]+$/)
      .max(255),
    reason: z.string().trim().min(10).max(500),
  })
  .strict();
const reasons = new Set([
  "missing_binding",
  "processing_failed",
  "event_order_ambiguous",
  "idempotency_window_expired",
]);
const hash = (v: unknown) =>
  createHash("sha256").update(JSON.stringify(v)).digest("hex");
export function advertReviewConfigured() {
  return (
    process.env.APP_ENV === "local" &&
    process.env.STRIPE_ADVERT_REVIEW_ENABLED === "true" &&
    process.env.PAYMENT_PROVIDER === "stripe_test" &&
    !!process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_") &&
    /^acct_[A-Za-z0-9_]+$/.test(process.env.STRIPE_ACCOUNT_ID || "")
  );
}
export class StripeAdvertReviewProvider implements AdvertCreationProvider {
  readonly accountId: string;
  private client: Stripe;
  constructor(httpClient?: ReturnType<typeof Stripe.createFetchHttpClient>) {
    ensure(
      advertReviewConfigured(),
      503,
      "Advert review resolution is not configured.",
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
function eligible(a: any) {
  ensure(
    a?.status === "review_required" &&
      reasons.has(a.review_reason) &&
      a.provider_object_id &&
      !a.captured_at &&
      !a.published_at &&
      !a.leased,
    409,
    "This hold needs a different finance action. Restore missing mappings first; captured, mismatched or cancelled payments require separate review.",
  );
}
async function order(db: DB, id: string, lock = "share") {
  const a = await one(
    db,
    `select *,lease_until>clock_timestamp() leased from private.advert_payment_orders where id=$1 for ${lock}`,
    [id],
  );
  ensure(a, 404, "Advert payment not found.");
  return a;
}
async function evidenceRows(db: DB, a: any) {
  const events = await rows(
    db,
    "select * from private.advert_provider_events where (order_id=$1 or object_id=$2) and event_type=any($3::text[]) order by id limit 101",
    [a.id, a.provider_object_id, Object.keys(advertEventStatuses)],
  );
  ensure(
    events.length <= 100,
    409,
    "This payment needs an extended evidence review.",
  );
  return events;
}
const state = (events: any[]) =>
  events.map((e) => ({
    id: e.id,
    fingerprint: e.fingerprint,
    status: e.status,
    error: e.error,
    attempts: e.attempts,
  }));
function matches(e: any, a: any) {
  return (
    e.platform_id === a.platform_id &&
    e.order_id === a.id &&
    e.job_id === a.job_id &&
    e.object_id === a.provider_object_id &&
    e.payload.amount === a.amount &&
    e.payload.currency === a.currency &&
    e.payload.status === advertEventStatuses[e.event_type] &&
    (e.event_type !== "payment_intent.succeeded" ||
      e.payload.amount_received === a.amount)
  );
}
function selection(a: any, events: any[], eventId: string) {
  const e = events.find((e) => e.provider_event_id === eventId);
  ensure(
    e && matches(e, a),
    409,
    "Recover the matching provider event before resolving this hold.",
  );
  ensure(
    events.every((x) => matches(x, a)),
    409,
    "Conflicting event identity or amount needs separate investigation.",
  );
  ensure(
    events
      .filter((x) => x.status === "review")
      .every((x) => reasons.has(x.error)),
    409,
    "A different event hold remains unresolved.",
  );
  ensure(
    Number(e.event_created) >= Number(a.last_event_created || 0) &&
      events.every((x) => Number(x.event_created) <= Number(e.event_created)),
    409,
    "A newer event exists. Refresh the evidence before resolving.",
  );
  ensure(
    e.event_type === "payment_intent.succeeded" ||
      !events.some((x) => x.event_type === "payment_intent.succeeded"),
    409,
    "Capture evidence cannot be superseded by a non-payment state.",
  );
  return e;
}
function proof(
  raw: Stripe.Event,
  intent: Stripe.PaymentIntent,
  a: any,
  e: any,
) {
  ensure(
    !raw.account && (!raw.context || raw.context === a.platform_id),
    409,
    "Provider event account mismatch.",
  );
  const projected = projectAdvertEvent(raw);
  ensure(
    projected.id === e.provider_event_id &&
      projected.fingerprint === e.fingerprint &&
      projected.supported &&
      projected.managed,
    409,
    "Provider evidence differs from the immutable event receipt.",
  );
  ensure(
    intent.object === "payment_intent" &&
      intent.id === a.provider_object_id &&
      intent.livemode === false &&
      intent.amount === a.amount &&
      intent.currency === a.currency &&
      intent.metadata?.advert_order_id === a.id &&
      intent.metadata?.job_id === a.job_id &&
      intent.status === e.payload.status &&
      Number.isSafeInteger(intent.amount_received) &&
      (intent.status === "succeeded"
        ? intent.amount_received === a.amount
        : intent.amount_received === 0),
    409,
    "Current payment state does not match the selected event. Recover its current event before resolving.",
  );
  return hash({
    event: e.fingerprint,
    id: intent.id,
    status: intent.status,
    amount: intent.amount,
    amount_received: intent.amount_received,
    currency: intent.currency,
    order_id: a.id,
    job_id: a.job_id,
  });
}
const result = (r: any) => ({
  receipt_id: r.id,
  order_id: r.order_id,
  outcome: r.outcome,
  message:
    r.outcome === "review_required"
      ? "Verified evidence was processed, but publication remains held. Review the new reason before further action."
      : "Verified evidence was processed. Refresh the receipt for the current payment and publication status.",
});
export async function resolveAdvertReview(
  u: User,
  id: string,
  input: unknown,
  provider?: AdvertCreationProvider,
) {
  z.uuid().parse(id);
  const v = command.parse(input),
    requestHash = hash({ id, ...v });
  const replay = (r: any) => {
    ensure(
      r.order_id === id &&
        r.actor_id === u.id &&
        r.request_fingerprint === requestHash,
      409,
      "This review command was already used with different details.",
    );
    return result(r);
  };
  const initial = await transaction(async (db) => {
    const a = await order(db, id);
    await authority(db, u);
    const prior = await one(
      db,
      "select * from private.advert_review_resolutions where command_id=$1",
      [v.command_id],
    );
    if (prior) return { prior, a, events: [], e: null };
    eligible(a);
    ensure(
      a.review_version === v.expected_revision,
      409,
      "Payment changed. Refresh before resolving.",
    );
    const events = await evidenceRows(db, a);
    return { a, events, e: selection(a, events, v.event_id), prior: null };
  });
  if (initial.prior) return replay(initial.prior);
  const source = provider || new StripeAdvertReviewProvider();
  ensure(
    source.accountId === initial.a.platform_id,
    409,
    "Provider account does not match this order.",
  );
  await transaction(async (db) => {
    await authority(db, u);
    const budget = await consumeRateLimit(
      db,
      rateLimitKey(process.env.RATE_LIMIT_SECRET!, "advert-review:v1", u.id),
      10,
      60,
    );
    ensure(
      budget.allowed,
      429,
      "Too many review requests. Try again in a minute.",
    );
    await audit(db, u.id, "advert.review_requested", id, {
      command_id: v.command_id,
      event_id: v.event_id,
      expected_revision: v.expected_revision,
      reason: v.reason,
    });
  });
  let raw: Stripe.Event, intent: Stripe.PaymentIntent;
  try {
    await source.verifyAccount();
  } catch {
    throw new AppError(
      503,
      "Provider account verification failed. The review hold is unchanged.",
    );
  }
  await transaction((db) => authority(db, u));
  try {
    raw = await source.retrieveEvent(v.event_id);
  } catch {
    throw new AppError(
      503,
      "Provider event could not be retrieved. The review hold is unchanged.",
    );
  }
  // Reject mismatched event identity before looking up another private object.
  ensure(
    raw.id === v.event_id &&
      !raw.account &&
      (!raw.context || raw.context === initial.a.platform_id) &&
      projectAdvertEvent(raw).fingerprint === initial.e.fingerprint,
    409,
    "Provider event differs from the stored evidence.",
  );
  await transaction((db) => authority(db, u));
  try {
    intent = await source.retrieveIntent(initial.a.provider_object_id);
  } catch {
    throw new AppError(
      503,
      "Current payment could not be retrieved. The review hold is unchanged.",
    );
  }
  const evidenceHash = proof(raw, intent, initial.a, initial.e);
  return transaction(async (db) => {
    await db.query(
      "select pg_advisory_xact_lock(hashtextextended('advert_review:'||$1,0))",
      [v.command_id],
    );
    // Workers lock event -> organisation/job -> order; acquire all observed event
    // locks in ID order before the same domain locks, never reverse that order.
    await rows(
      db,
      "select id from private.advert_provider_events where id=any($1::uuid[]) order by id for update",
      [initial.events.map((e) => e.id)],
    );
    const j = await getJob(db, initial.a.job_id, true),
      a = await order(db, id, "update");
    await authority(db, u);
    const prior = await one(
      db,
      "select * from private.advert_review_resolutions where command_id=$1",
      [v.command_id],
    );
    if (prior) return replay(prior);
    eligible(a);
    ensure(
      a.review_version === v.expected_revision,
      409,
      "Payment changed during provider verification. Refresh before resolving.",
    );
    const events = await evidenceRows(db, a);
    ensure(
      hash(state(events)) === hash(state(initial.events)),
      409,
      "Event processing changed during verification. Refresh before resolving.",
    );
    const e = selection(a, events, v.event_id);
    proof(raw, intent, a, e);
    const reviewed = events
      .filter((x) => x.status === "review")
      .map((x) => ({
        id: x.id,
        status: x.status,
        error: x.error,
        fingerprint: x.fingerprint,
      }));
    // Only this operator's exact current provider proof releases these known
    // retry/ordering holds. Original receipts remain immutable in the journal.
    await db.query(
      "update private.advert_provider_events set status='ignored',error=null,processed_at=clock_timestamp() where id=any($1::uuid[]) and id<>$2",
      [reviewed.map((x) => x.id), e.id],
    );
    const released = await one(
      db,
      "update private.advert_payment_orders set status='pending',review_reason=null,last_event_created=null,last_event_id=null,last_event_type=null,updated_at=clock_timestamp() where id=$1 returning *",
      [id],
    );
    await settleAdvertEvent(db, e, released, j);
    const final = await one(
      db,
      "select status from private.advert_payment_orders where id=$1",
      [id],
    );
    const receipt = await one(
      db,
      "insert into private.advert_review_resolutions(command_id,order_id,event_id,platform_id,object_id,prior_version,prior_reason,provider_status,request_fingerprint,evidence_fingerprint,reviewed_events,outcome,actor_id,auth_session_id,reason) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) returning *",
      [
        v.command_id,
        id,
        e.id,
        a.platform_id,
        a.provider_object_id,
        a.review_version,
        a.review_reason,
        intent.status,
        requestHash,
        evidenceHash,
        JSON.stringify(reviewed),
        final.status,
        u.id,
        u.auth_session_id,
        v.reason,
      ],
    );
    await audit(db, u.id, "advert.review_resolved", id, {
      command_id: v.command_id,
      receipt_id: receipt.id,
      event_id: e.id,
      outcome: final.status,
    });
    await emit(
      db,
      "finance.advert_review_resolved",
      "advert_review_resolution",
      receipt.id,
      u.id,
      await admins(db, "finance"),
      { advert_order_id: id },
    );
    return result(receipt);
  });
}
export function advertReviewRoutes(
  app: Express,
  provider?: AdvertCreationProvider,
) {
  app.post(
    "/api/v1/admin/advert-payments/:id/resolve-review",
    async (req, res) => {
      const u = financeStaff(req);
      res.setHeader("Cache-Control", "no-store");
      res.json(
        await resolveAdvertReview(
          { ...u, auth_session_id: req.authSessionId },
          z.uuid().parse(req.params.id),
          req.body,
          provider,
        ),
      );
    },
  );
}
