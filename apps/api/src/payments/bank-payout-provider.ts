import Stripe from "stripe";
import { z } from "zod";
import { ensure } from "../db.ts";
import { connectConfigured, connectSnapshot } from "./connect-provider.ts";
export interface BankPayoutProvider {
  platformId: string;
  verifyPlatform(): Promise<void>;
  verifyAccount(localId: string, accountId: string): Promise<void>;
  retrievePayout(accountId: string, payoutId: string): Promise<unknown>;
}
export interface BankPayoutDiscoveryProvider extends BankPayoutProvider {
  listPayouts(
    accountId: string,
    window: { cutoff: number; cursor: string | null },
  ): Promise<unknown>;
}
export class StripeBankPayoutProvider implements BankPayoutProvider {
  readonly platformId: string;
  private client: Stripe;
  constructor(httpClient?: ReturnType<typeof Stripe.createFetchHttpClient>) {
    ensure(connectConfigured(), 503, "Payout provider is not configured.");
    this.platformId = process.env.STRIPE_ACCOUNT_ID!;
    this.client = new Stripe(process.env.STRIPE_SECRET_KEY!, {
      timeout: 10000,
      maxNetworkRetries: 0,
      ...(httpClient ? { httpClient } : {}),
    });
  }
  async verifyPlatform() {
    ensure(
      (await this.client.accounts.retrieveCurrent()).id === this.platformId,
      409,
      "Provider platform mismatch.",
    );
  }
  async verifyAccount(localId: string, accountId: string) {
    ensure(accountId !== this.platformId, 409, "Connected account required.");
    connectSnapshot(
      await this.client.accounts.retrieve(accountId),
      localId,
      accountId,
    );
  }
  retrievePayout(accountId: string, payoutId: string) {
    return this.client.payouts.retrieve(
      payoutId,
      {},
      { stripeAccount: accountId },
    );
  }
  listPayouts(
    accountId: string,
    window: { cutoff: number; cursor: string | null },
  ) {
    return this.client.payouts.list(
      {
        limit: 50,
        created: { lte: window.cutoff },
        ...(window.cursor ? { starting_after: window.cursor } : {}),
      },
      { stripeAccount: accountId },
    );
  }
}
// Store no bank identity, destination identifier, description, metadata or failure message.
export function bankPayoutSnapshot(raw: unknown, id: string) {
  return z
    .object({
      id: z.literal(id),
      object: z.literal("payout"),
      livemode: z.literal(false),
      // Stripe also emits negative payouts when debiting a bank account.
      amount: z
        .number()
        .int()
        .min(-2147483648)
        .max(2147483647)
        .refine((amount) => amount !== 0, "Payout amount must be nonzero"),
      currency: z.string().regex(/^[a-z]{3}$/),
      created: z.number().int().nonnegative().max(253402300799),
      arrival_date: z.number().int().nonnegative().max(253402300799),
      status: z.enum(["pending", "in_transit", "paid", "failed", "canceled"]),
      method: z.enum(["standard", "instant"]),
      type: z.enum(["bank_account", "card"]),
      automatic: z.boolean(),
    })
    .parse(raw);
}
