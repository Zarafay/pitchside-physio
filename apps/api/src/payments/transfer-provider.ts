import Stripe from "stripe";
import { z } from "zod";
import { ensure } from "../db.ts";
import { connectConfigured, connectSnapshot } from "./connect-provider.ts";
export const transfersConfigured = () =>
  connectConfigured() && process.env.STRIPE_TRANSFERS_ENABLED === "true";
export interface TransferProvider {
  platformId: string;
  verifyPlatform(): Promise<void>;
  retrieveIntent(id: string): Promise<unknown>;
  retrieveCharge(id: string): Promise<unknown>;
  retrieveAccount(id: string): Promise<unknown>;
  createTransfer(t: any): Promise<unknown>;
  retrieveTransfer(id: string): Promise<unknown>;
}
export class StripeTransferProvider implements TransferProvider {
  readonly platformId: string;
  private client: Stripe;
  constructor(httpClient?: ReturnType<typeof Stripe.createFetchHttpClient>) {
    ensure(
      transfersConfigured(),
      503,
      "Sandbox practitioner transfers are not configured.",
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
      "Provider platform mismatch.",
    );
  }
  retrieveIntent(id: string) {
    return this.client.paymentIntents.retrieve(id);
  }
  retrieveCharge(id: string) {
    return this.client.charges.retrieve(id);
  }
  retrieveAccount(id: string) {
    return this.client.accounts.retrieve(id);
  }
  createTransfer(t: any) {
    return this.client.transfers.create(
      {
        amount: t.amount,
        currency: t.currency,
        destination: t.destination_id,
        source_transaction: t.source_charge,
        transfer_group: `booking_${t.booking_id}`,
        metadata: { pitchside_transfer_id: t.id, booking_id: t.booking_id },
      },
      { idempotencyKey: `pitchside:transfer:${t.id}` },
    );
  }
  retrieveTransfer(id: string) {
    return this.client.transfers.retrieve(id);
  }
}
const id = (prefix: string) =>
  z.string().regex(new RegExp(`^${prefix}_[A-Za-z0-9_]+$`));
export async function verifyTransferSource(p: TransferProvider, t: any) {
  ensure(p.platformId === t.platform_id, 409, "Provider platform mismatch.");
  await p.verifyPlatform();
  const a = connectSnapshot(
    await p.retrieveAccount(t.destination_id),
    t.connect_id,
    t.destination_id,
  );
  ensure(a.state === "ready", 409, "Connected account is not ready.");
  const intent = z
    .object({
      id: z.literal(t.payment_intent),
      object: z.literal("payment_intent"),
      livemode: z.literal(false),
      status: z.literal("succeeded"),
      amount: z.literal(t.captured_amount),
      amount_received: z.literal(t.captured_amount),
      currency: z.literal(t.currency),
      metadata: z.object({
        attempt_id: z.literal(t.attempt_id),
        booking_id: z.literal(t.booking_id),
      }),
      latest_charge: id("ch"),
    })
    .parse(await p.retrieveIntent(t.payment_intent));
  const charge = z
    .object({
      id: z.literal(intent.latest_charge),
      object: z.literal("charge"),
      livemode: z.literal(false),
      payment_intent: z.literal(t.payment_intent),
      paid: z.literal(true),
      captured: z.literal(true),
      disputed: z.literal(false),
      refunded: z.literal(false),
      amount: z.literal(t.captured_amount),
      amount_captured: z.literal(t.captured_amount),
      amount_refunded: z.literal(0),
      currency: z.literal(t.currency),
      payment_method_details: z.object({ type: z.literal("card") }),
      transfer_group: z.literal(`booking_${t.booking_id}`),
    })
    .parse(await p.retrieveCharge(intent.latest_charge));
  ensure(
    !t.source_charge || t.source_charge === charge.id,
    409,
    "Original source charge changed.",
  );
  return charge.id;
}
export function transferStateSnapshot(
  raw: unknown,
  t: any,
  candidate?: string,
) {
  const x = z
    .object({
      id: id("tr"),
      object: z.literal("transfer"),
      livemode: z.literal(false),
      amount: z.literal(t.amount),
      currency: z.literal(t.currency),
      destination: z.literal(t.destination_id),
      source_transaction: z.literal(t.source_charge),
      transfer_group: z.literal(`booking_${t.booking_id}`),
      metadata: z.object({
        pitchside_transfer_id: z.literal(t.id),
        booking_id: z.literal(t.booking_id),
      }),
      amount_reversed: z.number().int().min(0).max(t.amount),
      reversed: z.boolean(),
    })
    .parse(raw);
  ensure(!candidate || x.id === candidate, 409, "Transfer reference mismatch.");
  ensure(
    x.reversed === (x.amount_reversed === t.amount),
    409,
    "Invalid reversal total.",
  );
  return x;
}
export function transferSnapshot(raw: unknown, t: any, candidate?: string) {
  const x = transferStateSnapshot(raw, t, candidate);
  ensure(
    x.amount_reversed === 0,
    409,
    "Transfer has already been reversed; reconciliation is required.",
  );
  return x.id;
}
