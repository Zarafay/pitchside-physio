import { ensure, one, type DB } from "../db.ts";
import { admins, audit, emit } from "../events.ts";
export async function recordSubmitted(
  db: DB,
  t: any,
  providerId: string,
  actor: string | null,
) {
  ensure(
    !t.provider_transfer_id || t.provider_transfer_id === providerId,
    409,
    "Transfer mapping changed.",
  );
  if (t.status === "submitted") return;
  const row = await one(
    db,
    "update private.practitioner_transfers set status='submitted',provider_transfer_id=$2,submitted_at=clock_timestamp(),revision=revision+1,error=null,claim_token=null,lease_until=null where id=$1 returning revision",
    [t.id, providerId],
  );
  // Provider truth is retained even if a dispute/refund arrived after durable dispatch authorization.
  const b = await one(
    db,
    "update public.bookings set payout_status='released' where id=$1 returning practitioner_id,status,payment_status",
    [t.booking_id],
  );
  await emit(
    db,
    "transfer.submitted",
    "practitioner_transfer",
    t.id,
    actor,
    [b.practitioner_id],
    { revision: row.revision },
  );
  if (b.status !== "completed" || b.payment_status !== "paid")
    await emit(
      db,
      "finance.reconciliation_mismatch",
      "operations",
      t.booking_id,
      null,
      await admins(db, "finance"),
      { reason: "transfer_after_booking_changed" },
    );
  await audit(db, actor, "transfer.submitted", t.id, {
    booking_id: t.booking_id,
  });
}
export async function recordTransferReversal(
  db: DB,
  id: string,
  cumulative: number,
  origin: { eventId?: string; actor?: string },
) {
  // Callers own the booking then transfer locks. Signed cumulative totals only increase.
  const t = await one(
    db,
    "select * from private.practitioner_transfers where id=$1 for update",
    [id],
  );
  ensure(
    t?.submitted_at &&
      Number.isSafeInteger(cumulative) &&
      cumulative >= 0 &&
      cumulative <= t.amount,
    409,
    "Invalid transfer reversal evidence.",
  );
  if (cumulative <= t.amount_reversed) return false;
  await db.query(
    "insert into private.transfer_adjustments(transfer_id,event_id,recorded_by,previous_amount,cumulative_amount,currency) values($1,$2,$3,$4,$5,$6)",
    [
      id,
      origin.eventId ?? null,
      origin.actor ?? null,
      t.amount_reversed,
      cumulative,
      t.currency,
    ],
  );
  const row = await one(
    db,
    "update private.practitioner_transfers set amount_reversed=$2,revision=revision+1 where id=$1 returning revision",
    [id, cumulative],
  );
  const b = await one(
    db,
    "update public.bookings set payout_status='paused' where id=$1 returning practitioner_id",
    [t.booking_id],
  );
  await emit(
    db,
    "payout.reversed",
    "practitioner_transfer",
    id,
    origin.actor ?? null,
    [b.practitioner_id, ...(await admins(db, "finance"))],
    { revision: row.revision },
  );
  await audit(db, origin.actor ?? null, "transfer.reversal_recorded", id, {
    amount: cumulative - t.amount_reversed,
    cumulative_amount: cumulative,
    source: origin.eventId ? "provider_event" : "admin_reconciliation",
  });
  return true;
}
