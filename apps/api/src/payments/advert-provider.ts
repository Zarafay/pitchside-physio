import Stripe from "stripe";
import { ensure } from "../db.ts";
import type { PaymentIntentResult } from "./stripe-provider.ts";

export interface AdvertProvider {
  accountId: string;
  verifyAccount(): Promise<void>;
  createIntent(order: {
    id: string;
    job_id: string;
    amount: number;
    currency: string;
  }): Promise<PaymentIntentResult>;
  retrieveIntent(id: string): Promise<PaymentIntentResult>;
}
export class StripeAdvertProvider implements AdvertProvider {
  readonly accountId: string;
  private client: Stripe;
  constructor(httpClient?: ReturnType<typeof Stripe.createFetchHttpClient>) {
    ensure(
      process.env.APP_ENV === "local" &&
        process.env.PAYMENT_PROVIDER === "stripe_test" &&
        process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_") &&
        /^acct_[A-Za-z0-9_]+$/.test(process.env.STRIPE_ACCOUNT_ID || ""),
      503,
      "Advert sandbox provider is unavailable.",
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
      "Advert provider account mismatch.",
    );
  }
  async createIntent(order: {
    id: string;
    job_id: string;
    amount: number;
    currency: string;
  }) {
    return this.client.paymentIntents.create(
      {
        amount: order.amount,
        currency: order.currency,
        allowed_payment_method_types: ["card"],
        metadata: { advert_order_id: order.id, job_id: order.job_id },
      },
      { idempotencyKey: `pitchside:advert-intent:${order.id}` },
    );
  }
  async retrieveIntent(id: string) {
    return this.client.paymentIntents.retrieve(id);
  }
}
