import {financeRoute} from "../finance-notifications.ts";
import { one, type DB } from "../db.ts";
export const isBankPayoutNotice = (e: any) =>
  e.resource_type === "bank_payout_transition";
export async function bankPayoutNoticeContext(db: DB, e: any, uid: string) {
  if (
    !(
      await one(
        db,
        "select private.can_read_bank_payout_notice($1,$2) allowed",
        [e.id, uid],
      )
    )?.allowed
  )
    return null;
  const b = await one(
    db,
    `select a.user_id,b.amount from private.bank_payout_transitions t join private.bank_payouts b on b.id=t.payout_id join private.connect_accounts a on a.id=b.connect_id where t.id=$1`,
    [e.resource_id],
  );
  const body: Record<string, string> = {
    "payout.pending":
      "Your payment provider has a payout waiting to be sent. Open payout settings for its current status and expected arrival.",
    "payout.in_transit":
      "Your payment provider reports that a payout is on its way. Open payout settings for the latest status.",
    "payout.paid":
      "Your payment provider has marked a payout paid. This status can still be corrected by the provider. Review it in payout settings.",
    "payout.failed":
      "A bank payout failed according to the latest provider check. Review payout settings and contact support. No replacement payout has been created.",
    "payout.canceled":
      "Your payment provider reports that a payout was canceled. Open payout settings for the current status. This does not cancel a booking or refund a customer.",
    "payout.updated":
      "The expected arrival information for a payout changed. Open payout settings for the latest provider status.",
  };
  const debit: Record<string, { title: string; body: string }> = {
    "payout.pending": {
      title: "Bank debit pending",
      body: "Your payment provider reports a pending debit from your bank account to cover a negative provider balance. Review its current status in payout settings.",
    },
    "payout.in_transit": {
      title: "Bank debit in progress",
      body: "Your payment provider reports a bank debit in progress to cover a negative provider balance. Review its current status in payout settings.",
    },
    "payout.paid": {
      title: "Provider reports bank debit completed",
      body: "Your payment provider has marked a bank debit completed. This takes funds from your bank account to cover a negative provider balance. The provider can still correct this status; review payout settings.",
    },
    "payout.failed": {
      title: "Bank debit failed",
      body: "Your payment provider reports that a bank debit failed. Review payout settings and contact support. A failed debit does not confirm that your provider balance has been resolved.",
    },
    "payout.canceled": {
      title: "Bank debit canceled",
      body: "Your payment provider reports that a bank debit was canceled. Review payout settings for the current status. This does not confirm that your provider balance has been resolved.",
    },
    "payout.updated": {
      title: "Bank debit date updated",
      body: "The provider date for a bank debit changed. This debit takes funds from your bank account to cover a negative provider balance. Review payout settings for the latest status.",
    },
  };
  const notice = b.amount < 0 ? debit[e.event_type] : undefined;
  const content = notice?.body ?? body[e.event_type];
  return {
    href: uid === b.user_id ? "/payout-settings" : await financeRoute(db,uid,"/admin?tab=bank_payouts","bank_payouts"),
    title: notice?.title,
    body:
      notice && uid !== b.user_id
        ? content
            .replaceAll("Your payment provider", "The payment provider")
            .replaceAll("your bank account", "the practitioner's bank account")
            .replaceAll(
              "your provider balance",
              "the practitioner's provider balance",
            )
        : content,
  };
}
