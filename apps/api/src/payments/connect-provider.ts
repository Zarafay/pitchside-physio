import { appOrigin } from "../runtime-config.ts";
import Stripe from "stripe";
import { z } from "zod";
import { ensure } from "../db.ts";

export const connectConfigured = () =>
  process.env.PAYMENT_PROVIDER === "stripe_test" &&
  !!process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_") &&
  /^acct_[A-Za-z0-9_]+$/.test(process.env.STRIPE_ACCOUNT_ID || "");
export interface ConnectProvider {
  platformId: string;
  verifyPlatform(): Promise<void>;
  createAccount(id: string): Promise<unknown>;
  retrieveAccount(id: string): Promise<unknown>;
  listExternalAccounts(
    id: string,
    object: "bank_account" | "card",
    after?: string,
  ): Promise<unknown>;
  createLink(id: string): Promise<{ url: string; expires_at: number }>;
}
export class StripeConnectProvider implements ConnectProvider {
  readonly platformId: string;
  private client: Stripe;
  constructor(httpClient?: ReturnType<typeof Stripe.createFetchHttpClient>) {
    ensure(
      connectConfigured(),
      503,
      "Payout setup is unavailable. Your existing bookings are unchanged.",
    );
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
      "Provider account mismatch.",
    );
  }
  createAccount(id: string) {
    return this.client.accounts.create(
      {
        type: "express",
        country: "IE",
        capabilities: { transfers: { requested: true } },
        metadata: { pitchside_connect_id: id },
      },
      { idempotencyKey: `pitchside:connect:${id}` },
    );
  }
  retrieveAccount(id: string) {
    return this.client.accounts.retrieve(id);
  }
  listExternalAccounts(
    id: string,
    object: "bank_account" | "card",
    after?: string,
  ) {
    return this.client.accounts.listExternalAccounts(id, {
      object,
      limit: 100,
      ...(after ? { starting_after: after } : {}),
    });
  }
  createLink(id: string) {
    return this.client.accountLinks.create({
      account: id,
      type: "account_onboarding",
      return_url: `${appOrigin}/payout-settings?return=1`,
      refresh_url: `${appOrigin}/payout-settings?refresh=1`,
    });
  }
}
const list = z.array(z.string().max(200)).max(1000);
// Never persist bank details, personal verification fields, arbitrary metadata or hosted links.
export function connectSnapshot(
  raw: unknown,
  localId: string,
  accountId?: string,
) {
  const a = z
    .object({
      id: z.string().regex(/^acct_[A-Za-z0-9_]+$/),
      object: z.literal("account"),
      type: z.literal("express"),
      country: z.literal("IE"),
      metadata: z.object({ pitchside_connect_id: z.literal(localId) }),
      details_submitted: z.boolean(),
      payouts_enabled: z.boolean(),
      capabilities: z.object({
        transfers: z.enum(["active", "inactive", "pending"]).optional(),
      }),
      requirements: z.object({
        currently_due: list,
        past_due: list,
        pending_verification: list,
        disabled_reason: z.string().nullable(),
      }),
    })
    .parse(raw);
  ensure(!accountId || a.id === accountId, 409, "Connected account mismatch.");
  const requirements_due = new Set([
    ...a.requirements.currently_due,
    ...a.requirements.past_due,
  ]).size;
  const disabled = !!a.requirements.disabled_reason;
  const transfers_active = a.capabilities.transfers === "active";
  const state =
    a.details_submitted &&
    a.payouts_enabled &&
    transfers_active &&
    !disabled &&
    requirements_due === 0
      ? "ready"
      : requirements_due > 0 ||
          !a.details_submitted ||
          (disabled &&
            a.requirements.disabled_reason !==
              "requirements.pending_verification")
        ? "action_required"
        : "pending";
  return {
    account_id: a.id,
    state,
    details_submitted: a.details_submitted,
    payouts_enabled: a.payouts_enabled,
    transfers_active,
    requirements_due,
    pending_verification: a.requirements.pending_verification.length,
    disabled,
  };
}
