import Stripe from "stripe";
import { ensure } from "../db.ts";
export interface AdvertRefundProvider {
  accountId: string;
  verifyAccount(): Promise<void>;
  createRefund(r: {
    id: string;
    order_id: string;
    object_id: string;
    amount: number;
  }): Promise<unknown>;
  retrieveRefund(id: string): Promise<unknown>;
}
export function advertRefundConfigured() {
  return (
    process.env.APP_ENV === "local" &&
    process.env.PAYMENT_PROVIDER === "stripe_test" &&
    process.env.STRIPE_ADVERT_REFUNDS_ENABLED === "true" &&
    !!process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_") &&
    /^acct_[A-Za-z0-9_]+$/.test(process.env.STRIPE_ACCOUNT_ID || "")
  );
}
export class StripeAdvertRefundProvider implements AdvertRefundProvider {
  readonly accountId: string;
  private client: Stripe;
  constructor(httpClient?: ReturnType<typeof Stripe.createFetchHttpClient>) {
    ensure(
      advertRefundConfigured(),
      503,
      "Advert refund sandbox dispatch is unavailable.",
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
      "Advert refund provider account mismatch.",
    );
  }
  async createRefund(r: {
    id: string;
    order_id: string;
    object_id: string;
    amount: number;
  }) {
    return this.client.refunds.create(
      {
        payment_intent: r.object_id,
        amount: r.amount,
        metadata: {
          advert_refund_instruction_id: r.id,
          advert_order_id: r.order_id,
        },
      },
      { idempotencyKey: `pitchside:advert-refund:${r.id}` },
    );
  }
  async retrieveRefund(id: string) {
    return this.client.refunds.retrieve(id);
  }
}
