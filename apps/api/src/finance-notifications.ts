import { one, type DB } from "./db.ts";
export const financeNoticeSQL =
  "(o.event_type like 'finance.%' or o.event_type like 'chargeback.%' or o.event_type like 'refund.%' or o.event_type like 'payment.cancellation_%' or o.event_type='payment.late_success_review')";
export function isFinanceNotice(e: any) {
  return (
    /^(finance\.|chargeback\.|refund\.|payment\.cancellation_)/.test(
      e.event_type,
    ) || e.event_type === "payment.late_success_review"
  );
}
export async function financeRoute(
  db: DB,
  uid: string,
  fallback: string,
  tab: string,
  q?: string,
) {
  const p = await one(db, "select is_admin from public.profiles where id=$1", [
    uid,
  ]);
  return p?.is_admin
    ? fallback
    : `/finance?${new URLSearchParams({ tab, ...(q ? { q } : {}) })}`;
}
export async function financeNoticeContext(db: DB, e: any, uid: string) {
  if (
    !(
      await one(db, "select private.can_read_finance_notice($1,$2) allowed", [
        e.id,
        uid,
      ])
    )?.allowed
  )
    return null;
  if (e.resource_type === "advert_refund_event")
    return {
      href: `/finance?tab=advert_events&q=${e.resource_id}`,
      body: "Advert refund provider evidence needs finance review. Check its identity and existing receipts before starting another refund.",
    };
  if (e.resource_type === "advert_provider_event")
    return { href: `/finance?tab=advert_events&q=${e.resource_id}` };
  if (e.resource_type === "advert_review_resolution") {
    const r = await one(
      db,
      "select order_id from private.advert_review_resolutions where id=$1",
      [e.resource_id],
    );
    return r
      ? {
          href: `/advert-payments/${r.order_id}`,
          body: "Finance processed verified provider evidence for this advert payment. Open the receipt to check the current outcome and any remaining publication hold.",
        }
      : null;
  }
  if (e.resource_type === "advert_refund_review_resolution") {
    const receipt = await one(
      db,
      "select order_id from private.advert_refund_review_resolutions where id=$1",
      [e.resource_id],
    );
    return receipt
      ? {
          href: `/advert-payments/${receipt.order_id}`,
          body: "Finance reconciled verified provider evidence for an existing advert refund. No new refund was sent. Open the receipt for its current status and any remaining holds.",
        }
      : null;
  }
  if (e.resource_type === "advert_creation_reconciliation") {
    const receipt = await one(
      db,
      "select order_id from private.advert_creation_reconciliations where id=$1",
      [e.resource_id],
    );
    return receipt
      ? {
          href: `/advert-payments/${receipt.order_id}`,
          body: "The original advert payment mapping has been recovered from verified creation evidence. No new payment was created or confirmed. Existing review holds remain; review provider events separately.",
        }
      : null;
  }
  if (e.resource_type === "advert_refund_recovery_run")
    return {
      href: `/finance?tab=advert_refund_recovery&q=${e.resource_id}`,
      body:
        e.event_type === "finance.reconciliation_mismatch"
          ? "Advert refund recovery is held. Review the coverage and error before retrying. Missing events do not establish that no refund occurred."
          : e.event_type === "finance.recovery_retried"
            ? "Finance queued an advert refund event scan retry from its last committed page. This does not send a refund."
            : "The retried advert refund scan finished importing its coverage window. Imported events still need processing; refund review holds are unchanged.",
    };
  if (e.resource_type === "advert_recovery_run")
    return {
      href: `/finance?tab=advert_recovery&q=${e.resource_id}`,
      body:
        e.event_type === "finance.reconciliation_mismatch"
          ? "Advert payment recovery is held. Review the scan coverage and error before retrying. Missing events do not establish that no payment occurred."
          : e.event_type === "finance.recovery_retried"
            ? "Finance queued an advert event scan retry. It resumes from the last committed page when sandbox scanning is enabled. This does not retry a payment."
            : "The retried advert event scan finished importing its coverage window. Imported events still need processing; payment and publication holds are unchanged.",
    };
  const p = await one(db, "select is_admin from public.profiles where id=$1", [
    uid,
  ]);
  const payer =
    e.resource_type === "booking" &&
    (await one(
      db,
      "select 1 from public.bookings where id=$1 and payer_id=$2",
      [e.resource_id, uid],
    ));
  if (p?.is_admin || payer) return {};
  const tab = e.event_type.startsWith("chargeback.")
    ? "disputes"
    : e.event_type.startsWith("finance.")
      ? "provider_events"
      : e.event_type.startsWith("refund.")
        ? "bookings"
        : "payments";
  return {
    href: `/finance?${new URLSearchParams({ tab, ...(e.resource_id ? { q: e.resource_id } : {}) })}`,
  };
}
