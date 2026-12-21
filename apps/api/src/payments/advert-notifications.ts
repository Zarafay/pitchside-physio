import { one, type DB } from "../db.ts";

export async function advertPaymentNotice(db: DB, e: any, uid: string) {
  if (
    !(
      await one(
        db,
        "select private.can_read_advert_payment_notice($1,$2) allowed",
        [e.id, uid],
      )
    )?.allowed
  )
    return null;
  const a = await one(
    db,
    "select * from private.advert_payment_orders where id=$1",
    [e.resource_id],
  );
  if (e.event_type === "advert.refund_updated") {
    if (e.metadata.refund_execution === true) {
      const r = await one(
        db,
        "select r.amount,x.status,x.hold_reason from private.advert_refund_instructions r join private.advert_refund_executions x on x.instruction_id=r.id where r.id=$1 and r.order_id=$2",
        [e.metadata.refund_instruction_id, a.id],
      );
      const phase: Record<string, string> = {
        dispatching: "is being submitted. Return of funds is not yet confirmed",
        uncertain:
          "needs reconciliation because the provider response is uncertain. Do not start a replacement refund",
        pending: "is pending with the payment provider",
        requires_action: "requires payment-provider follow-up",
        succeeded:
          "was confirmed by the payment provider. Bank processing time may still apply",
        failed:
          "failed at the payment provider. Funds have not been confirmed returned",
        canceled:
          "was cancelled by the payment provider. Funds have not been confirmed returned",
        review:
          "needs finance reconciliation. Check the receipt for previously confirmed amounts",
      };
      return {
        href: `/advert-payments/${a.id}`,
        body: `The €${(r.amount / 100).toFixed(2)} advert refund ${phase[r.status]}. Open the payment receipt for its current status.`,
      };
    }
    const r = await one(
      db,
      "select amount,status from private.advert_refund_instructions where id=$1 and order_id=$2",
      [e.metadata.refund_instruction_id, a.id],
    );
    return {
      href: `/advert-payments/${a.id}`,
      body:
        r.status === "cancelled"
          ? `The unsent €${(r.amount / 100).toFixed(2)} advert refund instruction was cancelled. No refund was sent. Open the payment receipt for the current status.`
          : `A €${(r.amount / 100).toFixed(2)} advert refund instruction was recorded for review. Funds have not been returned. Open the payment receipt for the current status.`,
    };
  }
  return {
    href: `/advert-payments/${a.id}`,
    body:
      e.event_type === "advert.payment_succeeded"
        ? `Your €${(a.amount / 100).toFixed(2)} advert payment was received. ${e.metadata.published ? "Your paid advert period was published." : "Publication needs review. Please contact support before starting another payment."}`
        : e.metadata.cancelled
          ? "Your advert payment was cancelled. Your advert has not been published. Contact support before starting another payment."
          : "Your advert payment was unsuccessful. Your advert has not been published. You can retry the same payment from your advert.",
  };
}
