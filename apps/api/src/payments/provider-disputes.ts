import { recordDisputeBalances } from "./provider-balances.ts";
import { one, type DB } from "../db.ts";
import { admins, audit, emit } from "../events.ts";

export const disputeStatuses = new Set([
  "warning_needs_response",
  "warning_under_review",
  "warning_closed",
  "needs_response",
  "under_review",
  "appeal_needs_response",
  "appeal_under_review",
  "won",
  "lost",
  "prevented",
]);
export const closedDisputeStatuses = new Set([
  "warning_closed",
  "won",
  "lost",
  "prevented",
]);
export const chargebackEvents = new Set([
  "chargeback.opened",
  "chargeback.closed",
]);

// The caller owns the booking and attempt locks. This records a provider status,
// not a refund, balance movement, service cancellation or practitioner award.
export async function disputeEvent(
  db: DB,
  e: any,
  a: any,
  b: any,
): Promise<string | null> {
  const p = e.payload;
  if (
    !/^du_[A-Za-z0-9_]+$/.test(p.id) ||
    !/^ch_[A-Za-z0-9_]+$/.test(p.charge || "") ||
    !Number.isSafeInteger(p.amount) ||
    p.amount <= 0 ||
    p.currency !== a.currency ||
    !disputeStatuses.has(p.status) ||
    (p.evidence_due_by != null &&
      (!Number.isSafeInteger(p.evidence_due_by) ||
        p.evidence_due_by <= 0 ||
        p.evidence_due_by > 253402300799))
  )
    return "invalid_dispute_snapshot";
  if (
    e.event_type === "charge.dispute.closed" &&
    !closedDisputeStatuses.has(p.status)
  )
    return "invalid_closed_dispute";
  const old = await one(
    db,
    "select * from private.provider_disputes where id=$1 for update",
    [p.id],
  );
  if (
    old &&
    (old.attempt_id !== a.id ||
      old.charge_id !== p.charge ||
      old.amount !== p.amount ||
      old.currency !== p.currency)
  )
    return "dispute_mapping_mismatch";
  if (old && Number(e.event_created) < Number(old.last_event_at))
    return recordDisputeBalances(db, e, old);
  const due =
    p.evidence_due_by == null
      ? null
      : new Date(p.evidence_due_by * 1000).toISOString();
  const changed =
    !old ||
    old.status !== p.status ||
    (old.evidence_due_at?.toISOString() || null) !== due;
  if (
    old &&
    changed &&
    Number(e.event_created) === Number(old.last_event_at) &&
    !(
      e.event_type === "charge.dispute.closed" &&
      !closedDisputeStatuses.has(old.status)
    )
  )
    return "ambiguous_dispute_order";
  if (
    old &&
    closedDisputeStatuses.has(old.status) &&
    p.status !== old.status &&
    !(old.status === "lost" && p.status === "appeal_needs_response") &&
    !(old.status === "warning_closed" && p.status === "needs_response")
  )
    return "dispute_terminal_transition_requires_review";
  let caseId = old?.case_id;
  if (!caseId) {
    caseId = (await one(
      db,
      "insert into public.cases(booking_id,category,description,source) values($1,'chargeback_review','Payment provider dispute received. Review evidence and financial settlement separately from fixture arrangements.','provider') returning id",
      [b.id],
    ))!.id;
  }
  const r = (await one(
    db,
    `insert into private.provider_disputes(id,attempt_id,case_id,charge_id,amount,currency,status,evidence_due_at,last_event_at,last_event_id)
 values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) on conflict(id) do update set status=excluded.status,evidence_due_at=excluded.evidence_due_at,last_event_at=excluded.last_event_at,last_event_id=excluded.last_event_id,revision=provider_disputes.revision+case when $11 then 1 else 0 end,updated_at=now() returning *`,
    [
      p.id,
      a.id,
      caseId,
      p.charge,
      p.amount,
      p.currency,
      p.status,
      due,
      e.event_created,
      e.id,
      changed,
    ],
  ))!;
  await db.query(
    "update private.payment_attempts set status='review_required',review_reason='provider_dispute_settlement_required',updated_at=now() where id=$1",
    [a.id],
  );
  await db.query(
    "update public.bookings set payout_status=case when payout_status in('released','paid') then payout_status else 'paused' end,status=case when status in('confirmed','awaiting_completion','completed') then 'disputed' else status end,schedule_version=schedule_version+case when status in('confirmed','awaiting_completion','completed') then 1 else 0 end where id=$1",
    [b.id],
  );
  if (changed) {
    const type = closedDisputeStatuses.has(p.status)
      ? "chargeback.closed"
      : "chargeback.opened";
    await emit(db, type, "operations", caseId, null, await admins(db, "finance"), {
      dispute_id: r.id,
      dispute_revision: r.revision,
    });
    await audit(db, null, type, caseId, {
      dispute_id: r.id,
      revision: r.revision,
      provider_status: r.status,
    });
  }
  return recordDisputeBalances(db, e, r);
}

export async function chargebackContext(db: DB, e: any, userId: string) {
  if (
    !e.recipient_ids.includes(userId) ||
    !Number.isSafeInteger(e.metadata?.dispute_revision)
  )
    return null;
  const admin = await one(
    db,
    "select 1 from public.profiles where id=$1 and private.has_staff_permission(id,'finance')",
    [userId],
  );
  if (!admin) return null;
  const r = await one(
    db,
    "select * from private.provider_disputes where id=$1 and case_id=$2",
    [e.metadata.dispute_id, e.resource_id],
  );
  if (
    !r ||
    r.revision !== e.metadata.dispute_revision ||
    closedDisputeStatuses.has(r.status) !==
      (e.event_type === "chargeback.closed")
  )
    return null;
  const deadline = r.evidence_due_at
    ? new Intl.DateTimeFormat("en-IE", {
        timeZone: "Europe/Dublin",
        dateStyle: "medium",
        timeStyle: "short",
      }).format(r.evidence_due_at)
    : null;
  return {
    href: `/admin?tab=cases&q=${r.case_id}`,
    body: `Payment provider dispute status: ${r.status.replaceAll("_", " ")}.${deadline ? ` Evidence deadline: ${deadline} (Ireland time).` : ""} Review the private case. The provider outcome does not resolve the service case or authorise a payout; financial reconciliation remains required.`,
  };
}
