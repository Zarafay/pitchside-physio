import { type DB, rows } from "./db.ts";
import { createThread, parties } from "./domain.ts";
import { audit, emit } from "./events.ts";

// The caller holds the booking/job locks and has already checked settlement,
// reservation and eligibility. Redirects and client callbacks never call this.
export async function confirmPaidBooking(
  db: DB,
  b: any,
  j: any,
  actor: string,
) {
  await db.query(
    "update public.bookings set status='confirmed',payment_status='paid',reserved_until=null,identity_revealed_at=coalesce(identity_revealed_at,now()) where id=$1",
    [b.id],
  );
  await db.query("update public.jobs set status='filled' where id=$1", [
    b.job_id,
  ]);
  await db.query(
    "update public.quotes set status=case when id=$2 then 'accepted' else 'unsuccessful' end where job_id=$1 and status in ('pending','selected')",
    [b.job_id, b.quote_id],
  );
  const cid = await createThread(db, j, b.practitioner_id, "booking", b.id);
  await emit(db, "payment.succeeded", "booking", b.id, actor, [b.payer_id]);
  await emit(
    db,
    "booking.confirmed",
    "booking",
    b.id,
    actor,
    await parties(db, b),
  );
  const losers = await rows(
    db,
    "select practitioner_id from public.quotes where job_id=$1 and status='unsuccessful'",
    [b.job_id],
  );
  await emit(
    db,
    "quote.unsuccessful",
    "job",
    b.job_id,
    actor,
    losers.map((x) => x.practitioner_id),
  );
  await audit(db, actor, `${b.payment_provider}.payment_succeeded`, b.id, {
    conversation_id: cid,
  });
}
