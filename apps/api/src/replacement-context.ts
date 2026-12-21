import { one, rows, type DB } from "./db.ts";
export const replacementEvents = new Set([
  "replacement.requested",
  "replacement.confirmed",
  "replacement.withdrawn",
]);
export async function canArrangeReplacement(db: DB, b: any, uid: string) {
  return (
    b.practitioner_id === uid ||
    (!b.organisation_id && b.requester_id === uid) ||
    !!(
      b.organisation_id &&
      (await one(
        db,
        "select 1 from public.memberships where organisation_id=$1 and user_id=$2 and role in('owner','manager')",
        [b.organisation_id, uid],
      ))
    )
  );
}
export function replacementPossible(b: any) {
  return (
    !!b.identity_revealed_at &&
    ["confirmed", "disputed", "cancelled"].includes(b.status) &&
    new Date(b.starts_at) > new Date()
  );
}
export async function replacementSummary(db: DB, b: any, uid: string) {
  const requests = await rows(
    db,
    `select r.id,r.job_id,r.status,j.title,j.status job_status from private.replacement_requests r join public.jobs j on j.id=r.job_id where r.original_booking_id=$1 order by r.created_at desc`,
    [b.id],
  );
  return {
    can_arrange:
      replacementPossible(b) && (await canArrangeReplacement(db, b, uid)),
    requests,
  };
}
export async function replacementNotificationContext(
  db: DB,
  e: any,
  uid: string,
) {
  if (!replacementEvents.has(e.event_type)) return null;
  const r = await one(
    db,
    `select r.*,b.status original_status,b.requester_id,b.practitioner_id,b.payer_id,j.organisation_id,j.title from private.replacement_requests r join public.bookings b on b.id=r.original_booking_id join public.jobs j on j.id=b.job_id where r.id=$1`,
    [e.resource_id],
  );
  const expected =
    e.event_type === "replacement.requested"
      ? "open"
      : e.event_type === "replacement.confirmed"
        ? "confirmed"
        : "withdrawn";
  if (!r || r.status !== expected) return null;
  if (
    ![r.initiator_id, r.requester_id, r.practitioner_id, r.payer_id].includes(
      uid,
    ) &&
    !(await canArrangeReplacement(db, r, uid))
  )
    return null;
  const action =
    r.status === "open"
      ? r.original_status === "cancelled"
        ? "A linked replacement request is open. The original booking is already cancelled; its settlement remains separate."
        : "A linked replacement request is open. The original booking is under cancellation review."
      : r.status === "confirmed"
        ? "A separate replacement booking has been paid and confirmed."
        : "The linked replacement search has closed. Original-booking review is still separate.";
  return {
    href: `/bookings/${r.original_booking_id}`,
    body: `${r.title}\n\n${action}\nNo original refund, transfer of payment responsibility or payout is implied. Check the original and replacement records separately.`,
  };
}
