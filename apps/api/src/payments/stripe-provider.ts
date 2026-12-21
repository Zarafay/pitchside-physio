import { wakePaymentCancellation } from "./payment-cancellations.ts";
import Stripe from "stripe";
import { ensure, one, transaction, AppError } from "../db.ts";
import type { User } from "../auth.ts";
import { booking, getJob, eligible } from "../domain.ts";
import { emit, admins } from "../events.ts";

export interface PaymentIntentResult {
  id: string;
  status: string;
  client_secret: string | null;
  amount: number;
  currency: string;
  livemode: boolean;
  metadata?: Record<string, string>;
}
export interface PaymentProvider {
  accountId?: string;
  verifyAccount?(): Promise<void>;
  createIntent(attempt: {
    id: string;
    booking_id: string;
    amount: number;
    currency: string;
  }): Promise<PaymentIntentResult>;
  retrieveIntent(id: string): Promise<PaymentIntentResult>;
}
export class StripeTestProvider implements PaymentProvider {
  readonly accountId: string;
  private client: Stripe;
  constructor(httpClient?: ReturnType<typeof Stripe.createFetchHttpClient>) {
    ensure(
      process.env.PAYMENT_PROVIDER === "stripe_test" &&
        process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_") &&
        /^acct_[A-Za-z0-9_]+$/.test(process.env.STRIPE_ACCOUNT_ID || ""),
      503,
      "Stripe sandbox is not configured. Local simulated payments remain available.",
    );
    this.accountId = process.env.STRIPE_ACCOUNT_ID!;
    this.client = new Stripe(process.env.STRIPE_SECRET_KEY!, {
      maxNetworkRetries: 2,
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
  async createIntent(a: {
    id: string;
    booking_id: string;
    amount: number;
    currency: string;
  }) {
    return this.client.paymentIntents.create(
      {
        amount: a.amount,
        currency: a.currency,
        allowed_payment_method_types: ["card"],
        metadata: { attempt_id: a.id, booking_id: a.booking_id },
        transfer_group: `booking_${a.booking_id}`,
      },
      { idempotencyKey: `pitchside:intent:${a.id}` },
    );
  }
  async retrieveIntent(id: string) {
    return this.client.paymentIntents.retrieve(id);
  }
}

export async function preparePayment(
  u: User,
  bookingId: string,
  provider: PaymentProvider = new StripeTestProvider(),
) {
  const attempt = await transaction(async (db) => {
    const b = await booking(db, bookingId, u, true);
    ensure(
      b.payer_id === u.id,
      403,
      "Only the assigned payer can start payment.",
    );
    ensure(
      b.status === "awaiting_payment" &&
        new Date(b.reserved_until) > new Date(),
      409,
      "The reservation is no longer available.",
    );
    const j = await getJob(db, b.job_id, true);
    const p = await one<User>(
      db,
      "select * from public.profiles where id=$1 for update",
      [b.practitioner_id],
    );
    ensure(
      p && (await eligible(db, p, j)),
      409,
      "Practitioner eligibility changed.",
    );
    ensure(
      !(await one(
        db,
        "select 1 from public.payments where booking_id=$1 and kind='fixture'",
        [b.id],
      )),
      409,
      "A payment already exists for this booking.",
    );
    await db.query(
      "update public.bookings set payment_provider='stripe_test' where id=$1",
      [b.id],
    );
    const a = await one(
      db,
      "insert into private.payment_attempts(booking_id,amount,currency) values($1,$2,$3) on conflict(booking_id,provider) do update set booking_id=excluded.booking_id returning *",
      [b.id, b.fee + b.platform_fee, b.currency.toLowerCase()],
    );
    ensure(
      !["succeeded", "canceled", "review_required"].includes(a.status),
      409,
      "This payment attempt requires review or a new reservation.",
    );
    ensure(
      !a.provider_account_id || a.provider_account_id === provider.accountId,
      409,
      "Payment provider account changed. Reconciliation required.",
    );
    if (provider.accountId) {
      ensure(
        /^acct_[A-Za-z0-9_]+$/.test(provider.accountId) &&
          provider.verifyAccount,
        503,
        "Provider account verification is required.",
      );
      await db.query(
        "update private.payment_attempts set provider_account_id=coalesce(provider_account_id,$2) where id=$1",
        [a.id, provider.accountId],
      );
    }
    return a;
  });
  let intent: PaymentIntentResult;
  try {
    if (provider.accountId) await provider.verifyAccount!();
    intent = attempt.provider_object_id
      ? await provider.retrieveIntent(attempt.provider_object_id)
      : await provider.createIntent(attempt);
  } catch {
    throw new AppError(
      503,
      "Payment provider did not return a confirmed response. Retry this same reservation; do not create a second payment.",
    );
  }
  if (
    intent.livemode ||
    (provider.accountId &&
      (intent.metadata?.attempt_id !== attempt.id ||
        intent.metadata?.booking_id !== attempt.booking_id)) ||
    !intent.id.startsWith("pi_") ||
    intent.amount !== attempt.amount ||
    intent.currency !== attempt.currency ||
    ![
      "requires_payment_method",
      "requires_confirmation",
      "requires_action",
      "processing",
      "succeeded",
      "canceled",
    ].includes(intent.status)
  ) {
    await transaction(async (db) => {
      await db.query(
        "update private.payment_attempts set status='review_required',review_reason='unexpected_provider_response',updated_at=now() where id=$1",
        [attempt.id],
      );
      await emit(
        db,
        "finance.reconciliation_mismatch",
        "operations",
        attempt.id,
        null,
        await admins(db, "finance"),
        { reason: "unexpected_provider_response" },
      );
    });
    throw new AppError(
      502,
      "Payment provider returned an unexpected payment. Reconciliation is required.",
    );
  }
  await transaction(async (db) => {
    await db.query("select id from public.bookings where id=$1 for update", [
      bookingId,
    ]);
    const a = await one(
      db,
      "select * from private.payment_attempts where id=$1 for update",
      [attempt.id],
    );
    ensure(
      !a.provider_object_id || a.provider_object_id === intent.id,
      409,
      "Payment mapping changed. Contact support.",
    );
    // Provider responses never confirm the booking; only the signed inbox may.
    await db.query(
      "update private.payment_attempts set provider_object_id=$2,status=case when status='creating' then 'requires_payment_method' else status end,updated_at=now() where id=$1",
      [a.id, intent.id],
    );
    await wakePaymentCancellation(db, a.id);
  });
  // Keep the mapping even when the reservation changed during the network call:
  // a later provider event must still be reconciled. Never release a usable
  // client secret until the current booking and attempt are checked again.
  await transaction(async (db) => {
    const b = await booking(db, bookingId, u, true);
    ensure(
      b.payer_id === u.id,
      403,
      "Only the assigned payer can start payment.",
    );
    ensure(
      b.status === "awaiting_payment" &&
        new Date(b.reserved_until) > new Date(),
      409,
      "The reservation is no longer available. Refresh the booking for its current payment status.",
    );
    const j = await getJob(db, b.job_id, true);
    const p = await one<User>(
      db,
      "select * from public.profiles where id=$1 for update",
      [b.practitioner_id],
    );
    ensure(
      p && (await eligible(db, p, j)),
      409,
      "Practitioner eligibility changed.",
    );
    const a = await one(
      db,
      "select status from private.payment_attempts where id=$1 for update",
      [attempt.id],
    );
    ensure(
      a &&
        !["review_required", "canceled"].includes(a.status) &&
        intent.status !== "canceled",
      409,
      "This payment attempt requires review or a new reservation.",
    );
  });
  const pending = ["processing", "succeeded"].includes(intent.status);
  ensure(
    pending ||
      (typeof intent.client_secret === "string" &&
        intent.client_secret.startsWith(`${intent.id}_secret_`)),
    502,
    "The provider did not return a usable checkout. Retry this same booking.",
  );
  return {
    attempt_id: attempt.id,
    client_secret: pending ? null : intent.client_secret,
    status: intent.status,
    provider: "stripe_test",
    simulated: false,
    amount: attempt.amount,
    currency: attempt.currency,
  };
}
