import {financeAuthority} from "../finance-access.ts";
import Stripe from "stripe";
import { randomUUID } from "node:crypto";
import { pool, one, transaction, ensure, type DB } from "../db.ts";
import { admins, emit, audit } from "../events.ts";
import type { User } from "../auth.ts";
export interface CancelIntent {
  id: string;
  status: string;
  amount: number;
  amount_received: number;
  currency: string;
  livemode: boolean;
  metadata: Record<string, string>;
}
export interface CancellationProvider {
  accountId: string;
  verifyAccount(): Promise<void>;
  retrieveIntent(id: string): Promise<CancelIntent>;
  cancelIntent(id: string, commandId: string): Promise<CancelIntent>;
}
export function cancellationsConfigured() {
  return (
    process.env.STRIPE_CANCELLATIONS_ENABLED === "true" &&
    process.env.PAYMENT_PROVIDER === "stripe_test" &&
    !!process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_") &&
    /^acct_[A-Za-z0-9_]+$/.test(process.env.STRIPE_ACCOUNT_ID || "")
  );
}
export class StripeCancellationProvider implements CancellationProvider {
  readonly accountId: string;
  private client: Stripe;
  constructor(httpClient?: ReturnType<typeof Stripe.createFetchHttpClient>) {
    ensure(
      cancellationsConfigured(),
      503,
      "Sandbox cancellation dispatch is not configured.",
    );
    this.accountId = process.env.STRIPE_ACCOUNT_ID!;
    this.client = new Stripe(process.env.STRIPE_SECRET_KEY!, {
      maxNetworkRetries: 0,
      timeout: 10000,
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
  async retrieveIntent(id: string) {
    return this.client.paymentIntents.retrieve(id);
  }
  async cancelIntent(id: string, commandId: string) {
    return this.client.paymentIntents.cancel(
      id,
      { cancellation_reason: "abandoned" },
      { idempotencyKey: `pitchside:cancel:${commandId}` },
    );
  }
}
async function currentAdmin(db: DB, id: string) {
  return !!(await one(
    db,
    "select 1 from public.profiles where id=$1 and private.has_staff_permission(id,'finance')",
    [id],
  ));
}
async function announce(db: DB, r: any, type: string) {
  const b = await one(db, "select payer_id from public.bookings where id=$1", [
    r.booking_id,
  ]);
  await emit(
    db,
    type,
    "booking",
    r.booking_id,
    null,
    [
      ...(type === "payment.cancellation_confirmed" ? [b.payer_id] : []),
      ...(await admins(db, "finance")),
    ],
    { cancellation_id: r.id, cancellation_revision: r.revision },
  );
}
// Caller holds the booking lock and has just committed its reservation expiry.
export async function enqueuePaymentCancellation(db: DB, bookingId: string) {
  const r = await one(
    db,
    `insert into private.payment_cancellations(attempt_id,booking_id,account_id)
 select a.id,b.id,a.provider_account_id from private.payment_attempts a join public.bookings b on b.id=a.booking_id
 where b.id=$1 and b.payment_provider='stripe_test' and b.status='cancelled' and b.identity_revealed_at is null and b.reserved_until<=clock_timestamp()
 on conflict(attempt_id) do nothing returning *`,
    [bookingId],
  );
  if (r) await announce(db, r, "payment.cancellation_queued");
  return r;
}
export async function wakePaymentCancellation(db: DB, attemptId: string) {
  const r = await one(
    db,
    "update private.payment_cancellations set status='queued',revision=revision+1,error=null,failures=0,next_attempt_at=now(),updated_at=now() where attempt_id=$1 and status='held' and error='provider_mapping_missing' returning *",
    [attemptId],
  );
  if (r) await announce(db, r, "payment.cancellation_queued");
}
async function hold(db: DB, r: any, reason: string) {
  await db.query(
    "update private.payment_cancellations set status='held',claim_token=null,lease_until=null,error=$2,updated_at=now() where id=$1",
    [r.id, reason],
  );
  await announce(db, r, "payment.cancellation_held");
}
async function context(db: DB, bookingId: string) {
  const b = await one(
    db,
    "select *,clock_timestamp() db_now from public.bookings where id=$1 for update",
    [bookingId],
  );
  const a = await one(
    db,
    "select * from private.payment_attempts where booking_id=$1 for update",
    [bookingId],
  );
  const capture = await one(
    db,
    "select 1 from public.payments where booking_id=$1 and kind='fixture' and provider='stripe_test' and status='paid'",
    [bookingId],
  );
  return { b, a, capture };
}
function blocked(c: any) {
  if (
    !c.b ||
    !c.a ||
    c.b.payment_provider !== "stripe_test" ||
    c.b.status !== "cancelled" ||
    c.b.identity_revealed_at ||
    !c.b.reserved_until ||
    c.b.reserved_until > c.b.db_now
  )
    return "reservation_context_changed";
  if (c.capture || ["released", "paid"].includes(c.b.payout_status))
    return "captured_payment_requires_review";
  return null;
}
export async function claimCancellation(db: DB, accountId: string) {
  ensure(
    /^acct_[A-Za-z0-9_]+$/.test(accountId),
    400,
    "Invalid provider account.",
  );
  const hint = await one(
    db,
    "select * from private.payment_cancellations where (status='queued' and next_attempt_at<=now()) or (status='dispatching' and lease_until<=now()) order by created_at,id limit 1",
  );
  if (!hint) return null;
  const c = await context(db, hint.booking_id);
  const r = await one(
    db,
    "select *,clock_timestamp() db_now from private.payment_cancellations where id=$1 for update",
    [hint.id],
  );
  if (
    !r ||
    !["queued", "dispatching"].includes(r.status) ||
    (r.status === "dispatching" && r.lease_until > r.db_now) ||
    (r.status === "queued" && r.next_attempt_at > r.db_now)
  )
    return null;
  const reason =
    blocked(c) ||
    ((r.account_id && r.account_id !== accountId) ||
    (c.a.provider_account_id && c.a.provider_account_id !== accountId)
      ? "provider_account_changed"
      : null) ||
    (r.authorized_by && !(await currentAdmin(db, r.authorized_by))
      ? "authorizing_admin_no_longer_active"
      : null) ||
    (!c.a.provider_object_id && !r.candidate_intent_id
      ? "provider_mapping_missing"
      : null);
  if (reason) {
    await hold(db, r, reason);
    return null;
  }
  return one(
    db,
    `update private.payment_cancellations set status='dispatching',account_id=coalesce(account_id,$2),claim_token=$3,lease_until=clock_timestamp()+interval '45 seconds',attempts=attempts+1,updated_at=now()
 where id=$1 returning *, $4::text intent_id,$5::int amount,$6::text currency`,
    [
      r.id,
      accountId,
      randomUUID(),
      c.a.provider_object_id || r.candidate_intent_id,
      c.a.amount,
      c.a.currency,
    ],
  );
}
async function leased(db: DB, r: any) {
  const c = await context(db, r.booking_id);
  const row = await one(
    db,
    "select *,clock_timestamp() db_now from private.payment_cancellations where id=$1 for update",
    [r.id],
  );
  if (
    !row ||
    row.status !== "dispatching" ||
    row.claim_token !== r.claim_token ||
    row.lease_until <= row.db_now
  )
    return null;
  return { c, row };
}
async function live(db: DB, r: any) {
  ensure(
    (
      await one(db, "select clock_timestamp()<$1::timestamptz ok", [
        r.lease_until,
      ])
    )?.ok,
    409,
    "Cancellation worker lease expired before commit.",
  );
}
function matches(r: any, p: CancelIntent) {
  return (
    p.id === r.intent_id &&
    p.livemode === false &&
    p.amount === r.amount &&
    p.currency === r.currency &&
    Number.isSafeInteger(p.amount_received) &&
    p.amount_received >= 0 &&
    p.metadata?.attempt_id === r.attempt_id &&
    p.metadata?.booking_id === r.booking_id &&
    [
      "requires_payment_method",
      "requires_confirmation",
      "requires_action",
      "requires_capture",
      "processing",
      "canceled",
      "succeeded",
    ].includes(p.status)
  );
}
// Recheck DB authority after GET, before issuing cancel. Also retain a verified
// candidate mapping so a callback received before/after this point can reconcile.
export async function observeCancellation(r: any, p: CancelIntent) {
  return transaction(async (db) => {
    const owned = await leased(db, r);
    if (!owned) return false;
    const { c, row } = owned;
    const reason =
      blocked(c) ||
      (!matches(r, p) ? "unexpected_provider_intent" : null) ||
      (c.a.provider_object_id && c.a.provider_object_id !== p.id
        ? "payment_mapping_changed"
        : null) ||
      (c.a.provider_account_id && c.a.provider_account_id !== r.account_id
        ? "provider_account_changed"
        : null) ||
      (row.authorized_by && !(await currentAdmin(db, row.authorized_by))
        ? "authorizing_admin_no_longer_active"
        : null);
    if (reason) {
      await hold(db, row, reason);
      await live(db, row);
      return false;
    }
    const other = await one(
      db,
      "select 1 from private.payment_attempts where provider_object_id=$1 and id<>$2",
      [p.id, r.attempt_id],
    );
    if (other) {
      await hold(db, row, "payment_mapping_changed");
      await live(db, row);
      return false;
    }
    await db.query(
      "update private.payment_attempts set provider_object_id=$2,provider_account_id=coalesce(provider_account_id,$3),updated_at=now() where id=$1",
      [r.attempt_id, p.id, r.account_id],
    );
    if (p.status === "succeeded" || p.amount_received > 0) {
      await db.query(
        "update private.payment_attempts set status='review_required',review_reason='capture_observed_during_expiry_cancellation',updated_at=now() where id=$1",
        [r.attempt_id],
      );
      await db.query(
        "update public.bookings set payment_status='review_required',payout_status='paused' where id=$1",
        [r.booking_id],
      );
      await hold(db, row, "captured_payment_requires_review");
      await live(db, row);
      return false;
    }
    if (p.status === "canceled") {
      await db.query(
        "update private.payment_cancellations set status='canceled',claim_token=null,lease_until=null,error=null,updated_at=now() where id=$1",
        [r.id],
      );
      await db.query(
        "update private.payment_attempts set status=case when status in('review_required','succeeded') then status else 'canceled' end,updated_at=now() where id=$1",
        [r.attempt_id],
      );
      await audit(db, null, "payment.expired_intent_canceled", r.id, {
        booking_id: r.booking_id,
        provider_object_id: p.id,
      });
      await announce(db, row, "payment.cancellation_confirmed");
      await live(db, row);
      return false;
    }
    await live(db, row);
    return true;
  });
}
export async function failCancellation(r: any) {
  return transaction(async (db) => {
    const owned = await leased(db, r);
    if (!owned) return;
    const row = owned.row;
    await db.query(
      "update private.payment_cancellations set failures=failures+1 where id=$1",
      [r.id],
    );
    if (row.failures + 1 >= 5)
      await hold(db, row, "provider_response_uncertain");
    else
      await db.query(
        "update private.payment_cancellations set status='queued',claim_token=null,lease_until=null,error='provider_response_uncertain',next_attempt_at=now()+($2*interval '1 second'),updated_at=now() where id=$1",
        [r.id, Math.min(3600, 15 * 2 ** row.failures)],
      );
    await live(db, row);
  });
}
export async function dispatchCancellations(provider?: CancellationProvider) {
  if (!provider && !cancellationsConfigured()) return false;
  const client = provider || new StripeCancellationProvider();
  const r = await transaction((db) => claimCancellation(db, client.accountId));
  if (!r) return false;
  try {
    await client.verifyAccount();
    if (
      !(await observeCancellation(r, await client.retrieveIntent(r.intent_id)))
    )
      return true;
    // The provider arbitrates a concurrent capture/cancel. A failure is retried
    // through GET; it never creates a replacement intent, charge or refund.
    const result = await client.cancelIntent(r.intent_id, r.id);
    if (await observeCancellation(r, result)) await failCancellation(r);
    return true;
  } catch {
    await failCancellation(r);
    return false;
  }
}
// Caller holds booking and attempt locks while recording a verified capture.
export async function holdCancellationForCapture(db: DB, attemptId: string) {
  const r = await one(
    db,
    "select * from private.payment_cancellations where attempt_id=$1 for update",
    [attemptId],
  );
  if (
    r &&
    (r.status !== "held" || r.error !== "captured_payment_requires_review")
  )
    await hold(db, r, "captured_payment_requires_review");
}
export async function cancellationStatus(bookingId: string) {
  const b = await one(pool, "select id from public.bookings where id=$1", [
    bookingId,
  ]);
  ensure(b, 404, "Booking not found.");
  const r = await one(
    pool,
    `select c.id,c.status,c.revision,c.attempts,c.failures,c.error,c.candidate_intent_id,c.created_at,c.updated_at,a.provider_object_id from private.payment_cancellations c join private.payment_attempts a on a.id=c.attempt_id where c.booking_id=$1`,
    [bookingId],
  );
  return { dispatch_enabled: cancellationsConfigured(), request: r || null };
}
export async function retryCancellation(
  u: User,
  id: string,
  revision: number,
  reason: string,
  candidate?: string,
) {
  return transaction(async (db) => {
    const hint = await one(
      db,
      "select booking_id from private.payment_cancellations where id=$1",
      [id],
    );
    ensure(hint, 404, "Cancellation request not found.");
    const c = await context(db, hint.booking_id),
      r = await one(
        db,
        "select * from private.payment_cancellations where id=$1 for update",
        [id],
      );
    await financeAuthority(db,u.id,u.auth_session_id);
    ensure(
      r.revision === revision,
      409,
      "Cancellation request changed. Refresh before retrying.",
    );
    ensure(
      r.status === "held",
      409,
      "Only held cancellation requests can be retried.",
    );
    ensure(
      !blocked(c),
      409,
      "Booking or capture state requires a separate settlement review.",
    );
    ensure(
      !candidate || /^pi_[A-Za-z0-9_]+$/.test(candidate),
      400,
      "Invalid payment identifier.",
    );
    ensure(
      !candidate ||
        !c.a.provider_object_id ||
        candidate === c.a.provider_object_id,
      409,
      "An existing payment mapping cannot be replaced.",
    );
    ensure(
      c.a.provider_object_id || candidate || r.candidate_intent_id,
      409,
      "Locate the original provider intent; never create a replacement payment.",
    );
    const next = await one(
      db,
      "update private.payment_cancellations set status='queued',revision=revision+1,failures=0,error=null,next_attempt_at=now(),authorized_by=$2,candidate_intent_id=coalesce($3,candidate_intent_id),updated_at=now() where id=$1 returning *",
      [id, u.id, candidate || null],
    );
    await audit(db, u.id, "payment.cancellation_retried", id, {
      reason,
      ...(candidate ? { candidate_intent_id: candidate } : {}),
    });
    await announce(db, next, "payment.cancellation_queued");
    return { id, status: "queued" };
  });
}
export const cancellationEvents = new Set([
  "payment.cancellation_queued",
  "payment.cancellation_held",
  "payment.cancellation_confirmed",
]);
export async function cancellationContext(db: DB, e: any, uid: string) {
  const r = await one(
    db,
    "select c.*,b.payer_id,b.payment_status from private.payment_cancellations c join public.bookings b on b.id=c.booking_id where c.id=$1",
    [e.metadata?.cancellation_id || null],
  );
  if (
    !r ||
    e.resource_type !== "booking" ||
    e.resource_id !== r.booking_id ||
    e.metadata?.cancellation_revision !== r.revision ||
    !e.recipient_ids.includes(uid)
  )
    return null;
  const admin = await currentAdmin(db, uid),
    confirmed = e.event_type === "payment.cancellation_confirmed";
  if (!admin && (!confirmed || r.payer_id !== uid)) return null;
  if (
    confirmed
      ? r.status !== "canceled" ||
        ["paid", "partially_refunded", "refunded", "review_required"].includes(
          r.payment_status,
        )
      : e.event_type === "payment.cancellation_held"
        ? r.status !== "held"
        : !["queued", "dispatching"].includes(r.status)
  )
    return null;
  return {
    href: admin ? "/admin?tab=payments" : `/bookings/${r.booking_id}`,
    body: confirmed
      ? "The unused payment intent for this expired reservation was canceled. This does not confirm a refund or restore the booking."
      : e.event_type === "payment.cancellation_held"
        ? "An expired reservation payment needs administrator reconciliation. No replacement charge or refund was created."
        : "Cancellation of an expired reservation payment was queued. Provider confirmation is still pending.",
  };
}
