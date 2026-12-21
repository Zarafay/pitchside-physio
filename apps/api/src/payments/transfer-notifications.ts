import {financeRoute} from "../finance-notifications.ts";
import { one, type DB } from "../db.ts";
export const transferEvents = new Set([
  "transfer.submitted",
  "transfer.failed",
  "payout.reversed",
]);
export async function transferNoticeContext(db: DB, e: any, uid: string) {
  if (
    !transferEvents.has(e.event_type) ||
    !(
      await one(db, "select private.can_read_transfer_notice($1,$2) allowed", [
        e.id,
        uid,
      ])
    )?.allowed
  )
    return null;
  const t = await one(
    db,
    "select t.booking_id,b.practitioner_id from private.practitioner_transfers t join public.bookings b on b.id=t.booking_id where t.id=$1",
    [e.resource_id],
  );
  return {
    href:
      uid === t.practitioner_id
        ? `/bookings/${t.booking_id}`
        : await financeRoute(db,uid,`/admin?tab=transfers&q=${t.booking_id}`,"transfers",t.booking_id),
    body:
      e.event_type === "payout.reversed"
        ? "The provider has reversed some or all of your connected-account transfer. Support is reviewing the release. This is not a customer refund or a confirmed bank payout. Open the booking for the current status."
        : e.event_type === "transfer.submitted"
          ? "The provider accepted your practitioner transfer. This is a transfer to your connected payment account, not confirmation of a bank payout. Open the booking for the current status."
          : "Your practitioner transfer needs review. It could not be safely completed or confirmed. Support will reconcile the original instruction before any further release; bank payout success is not confirmed.",
  };
}
