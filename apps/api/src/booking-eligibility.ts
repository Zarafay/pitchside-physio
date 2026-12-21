import { createHash } from "node:crypto";
import { one, rows, pool, transaction, type DB } from "./db.ts";
import type { User } from "./auth.ts";
import { eligible, parties } from "./domain.ts";
import { admins, emit, audit } from "./events.ts";

export const bookingEligibilityEvents = new Set([
  "booking.eligibility_at_risk",
  "booking.eligibility_recovered",
]);
const projection = `select b.*,j.profession,j.arrival_at,clock_timestamp() as db_now
 from public.bookings b join public.jobs j on j.id=b.job_id`;
function active(b: any) {
  return (
    [
      "awaiting_payment",
      "confirmed",
      "awaiting_completion",
      "disputed",
    ].includes(b.status) &&
    +new Date(b.ends_at) > +new Date(b.db_now) &&
    (b.status !== "awaiting_payment" ||
      +new Date(b.reserved_until) > +new Date(b.db_now))
  );
}
function contextKey(b: any) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        "booking-eligibility-v1",
        b.practitioner_id,
        b.schedule_version,
        new Date(b.arrival_at).toISOString(),
        new Date(b.ends_at).toISOString(),
        b.profession,
      ]),
    )
    .digest("hex");
}
async function phase(db: DB, b: any, p: User | undefined | null) {
  if (!active(b)) return "inactive";
  return p?.account_state === "active" && (await eligible(db, p, b))
    ? "clear"
    : "risk";
}

// Profile -> pre-provisioned state. Never lock a booking/job from this path:
// payment and reschedule already lock those before acquiring the profile.
async function review(
  db: DB,
  bookingId: string,
  p: User,
  actorId: string | null,
) {
  const prior = await one(
    db,
    "select * from private.booking_eligibility_state where booking_id=$1 for update",
    [bookingId],
  );
  if (!prior) return;
  const b = await one(db, `${projection} where b.id=$1`, [bookingId]);
  if (!b || b.practitioner_id !== p.id) return;
  const next = await phase(db, b, p),
    key = contextKey(b);
  const changed = prior.phase !== next || prior.context_key !== key;
  const s = await one(
    db,
    `update private.booking_eligibility_state set practitioner_id=$2,phase=$3,context_key=$4,
    revision=revision+case when $5 then 1 else 0 end,checked_at=clock_timestamp(),
    changed_at=case when $5 then clock_timestamp() else changed_at end where booking_id=$1 returning revision`,
    [b.id, p.id, next, key, changed],
  );
  if (!changed) return;
  const metadata = { risk_revision: s.revision, context_key: key };
  const recipients = [...(await parties(db, b)), ...(await admins(db))];
  if (next === "risk") {
    await emit(
      db,
      "booking.eligibility_at_risk",
      "booking",
      b.id,
      actorId,
      recipients,
      metadata,
    );
    await audit(db, actorId, "booking.eligibility_at_risk", b.id, metadata);
  } else if (
    next === "clear" &&
    prior.phase === "risk" &&
    prior.practitioner_id === p.id
  ) {
    await emit(
      db,
      "booking.eligibility_recovered",
      "booking",
      b.id,
      actorId,
      recipients,
      metadata,
    );
    await audit(db, actorId, "booking.eligibility_recovered", b.id, metadata);
  }
}
export async function reviewPractitionerBookings(
  db: DB,
  userId: string,
  actorId: string | null,
) {
  const p = await one<User>(
    db,
    "select * from public.profiles where id=$1 for update",
    [userId],
  );
  if (!p) return;
  const bookings = await rows(
    db,
    `select b.id from public.bookings b join private.booking_eligibility_state s on s.booking_id=b.id
    where b.practitioner_id=$1 and (b.status in('awaiting_payment','confirmed','awaiting_completion','disputed') or s.phase='risk') order by b.id`,
    [userId],
  );
  for (const b of bookings) await review(db, b.id, p, actorId);
}
// Bounded, oldest-first periodic reconciliation catches availability/schedule,
// time and administrative changes. Busy profiles are skipped, never blocked.
export async function maintainBookingEligibility(bookingId?: string) {
  const due = await rows(
    pool,
    `select b.id,b.practitioner_id from private.booking_eligibility_state s join public.bookings b on b.id=s.booking_id
    where ($1::uuid is null or b.id=$1) and
    ((b.status in('awaiting_payment','confirmed','awaiting_completion','disputed') and b.ends_at>clock_timestamp()) or s.phase='risk')
    order by s.checked_at,b.id limit 100`,
    [bookingId || null],
  );
  for (const b of due)
    await transaction(async (db) => {
      const p = await one<User>(
        db,
        "select * from public.profiles where id=$1 for update skip locked",
        [b.practitioner_id],
      );
      if (p) await review(db, b.id, p, null);
    });
}
export async function bookingEligibilityContext(
  db: DB,
  event: any,
  recipient: string,
) {
  if (
    !bookingEligibilityEvents.has(event.event_type) ||
    event.resource_type !== "booking" ||
    !event.recipient_ids.includes(recipient) ||
    !Number.isInteger(event.metadata?.risk_revision)
  )
    return null;
  const s = await one(
    db,
    "select * from private.booking_eligibility_state where booking_id=$1",
    [event.resource_id],
  );
  if (
    !s ||
    s.revision !== event.metadata.risk_revision ||
    s.context_key !== event.metadata.context_key
  )
    return null;
  const b = await one(db, `${projection} where b.id=$1`, [event.resource_id]);
  if (!b || s.context_key !== contextKey(b)) return null;
  const p = await one<User>(db, "select * from public.profiles where id=$1", [
    b.practitioner_id,
  ]);
  const current = await phase(db, b, p),
    expected =
      event.event_type === "booking.eligibility_at_risk" ? "risk" : "clear";
  if (current !== expected || s.phase !== expected) return null;
  const r = await one(
    db,
    "select account_state,verification_status,is_admin from public.profiles where id=$1",
    [recipient],
  );
  if (
    !r ||
    r.account_state !== "active" ||
    r.verification_status === "suspended"
  )
    return null;
  if (!r.is_admin && !(await parties(db, b)).includes(recipient)) return null;
  return {
    href: `/bookings/${b.id}`,
    body:
      expected === "risk"
        ? "Current eligibility checks for this cover need attention. Open the booking to review arrangements and contact support if needed. Private practitioner documents are not shared."
        : "Current eligibility checks for this cover now pass. Review the booking for its current payment, schedule and case status. This update does not confirm payment, resolve a dispute or release a payout.",
  };
}
export async function bookingEligibilityView(db: DB, id: string) {
  const b = await one(db, `${projection} where b.id=$1`, [id]);
  if (!b || !active(b)) return null;
  const p = await one<User>(db, "select * from public.profiles where id=$1", [
    b.practitioner_id,
  ]);
  const risk = (await phase(db, b, p)) === "risk";
  return {
    at_risk: risk,
    summary: risk
      ? "Eligibility checks need attention"
      : "Current eligibility checks pass",
    detail: risk
      ? "Review cover arrangements with the practitioner and contact support if needed. Private evidence is not shared with the club."
      : "Payment, schedule and any open case remain separately governed. These checks do not confirm payment or release a payout.",
  };
}
