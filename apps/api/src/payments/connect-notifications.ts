import { one, type DB } from "../db.ts";
export const connectEvents = new Set([
  "connect.ready",
  "connect.action_required",
  "payout.details_changed",
]);
export async function connectNoticeContext(db: DB, e: any, uid: string) {
  if (
    !connectEvents.has(e.event_type) ||
    !(
      await one(
        db,
        e.event_type === "payout.details_changed"
          ? "select private.can_read_payout_detail_notice($1,$2) allowed"
          : "select private.can_read_connect_notice($1,$2) allowed",
        [e.id, uid],
      )
    )?.allowed
  )
    return null;
  return {
    href: "/payout-settings",
    body:
      e.event_type === "payout.details_changed"
        ? "A provider check confirmed a change to your payout destinations or their settings. Open payout settings to review your account securely with the payment provider. If you did not make this change, contact support immediately. No bank or card details are included in this notice."
        : e.event_type === "connect.ready"
          ? "Your payout account is ready according to the latest provider check. Booking completion, disputes and payment release are reviewed separately."
          : "Your payout account needs attention. Open payout settings to review the status and continue securely with the payment provider. No bank or identity details are included in this notification.",
  };
}
