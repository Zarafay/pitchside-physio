import { z } from "zod";
import { one, type DB } from "../db.ts";
import { transferStateSnapshot } from "./transfer-provider.ts";
import {
  recordSubmitted,
  recordTransferReversal,
} from "./transfer-settlement.ts";
const ref = (prefix: string) =>
  z
    .string()
    .regex(new RegExp(`^${prefix}_[A-Za-z0-9_]+$`))
    .max(128);
export const transferProviderEvents = new Set([
  "transfer.created",
  "transfer.updated",
  "transfer.reversed",
]);
export function projectTransferObject(raw: unknown) {
  return z
    .object({
      id: ref("tr"),
      object: z.literal("transfer"),
      livemode: z.literal(false),
      amount: z.number().int().positive().max(2147483647),
      amount_reversed: z.number().int().min(0).max(2147483647),
      reversed: z.boolean(),
      currency: z.literal("eur"),
      destination: ref("acct"),
      source_transaction: ref("ch"),
      transfer_group: z.string().max(100),
      metadata: z.object({
        pitchside_transfer_id: z.uuid(),
        booking_id: z.uuid(),
      }),
    })
    .refine(
      (x) =>
        x.amount_reversed <= x.amount &&
        x.reversed === (x.amount_reversed === x.amount),
      "Invalid reversal total",
    )
    .parse(raw);
}
export async function applyTransferEvent(
  db: DB,
  e: any,
): Promise<{ review?: string; defer?: string } | null> {
  const p = projectTransferObject(e.payload);
  const hint = await one(
    db,
    "select booking_id from private.practitioner_transfers where id=$1",
    [p.metadata.pitchside_transfer_id],
  );
  if (!hint) return { defer: "transfer_mapping_not_available" };
  await db.query("select id from public.bookings where id=$1 for update", [
    hint.booking_id,
  ]);
  const t = await one(
    db,
    "select * from private.practitioner_transfers where id=$1 for update",
    [p.metadata.pitchside_transfer_id],
  );
  if (
    t.platform_id !== e.platform_id ||
    !t.first_sent_at ||
    !t.source_charge ||
    t.status === "cancelled"
  )
    return { review: "transfer_dispatch_binding_mismatch" };
  try {
    transferStateSnapshot(p, t, t.provider_transfer_id ?? undefined);
  } catch {
    return { review: "transfer_provider_evidence_mismatch" };
  }
  await recordSubmitted(db, t, p.id, null);
  await recordTransferReversal(db, t.id, p.amount_reversed, { eventId: e.id });
  return null;
}
