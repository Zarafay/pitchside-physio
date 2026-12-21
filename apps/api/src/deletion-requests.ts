import { one, rows, transaction, type DB } from "./db.ts";
import { emit, admins } from "./events.ts";
export const deletionEvents = new Set([
  "account.deletion_requested",
  "account.deletion_review_updated",
  "account.deletion_cancelled",
  "account.deletion_review_due",
]);
export async function deletionHolds(db: DB, uid: string) {
  // Counts describe work to resolve, not statutory retention decisions. Always
  // reread them: a historical review must never authorise a later purge.
  const row = await one(
    db,
    `select
 (select case when p.is_admin and not exists(select 1 from public.profiles other where other.id<>$1 and other.is_admin and other.account_state='active' and other.verification_status<>'suspended') then 1 else 0 end from public.profiles p where p.id=$1) platform_admin,
 (select count(*)::int from private.payer_requests where status='pending' and $1 in(proposer_id,proposed_payer_id,previous_payer_id)) pending_payer_consents,
 (select count(*)::int from private.ownership_requests where status='pending' and $1 in(proposer_id,target_id)) pending_ownership_consents,
 (select count(*)::int from public.memberships where user_id=$1 and role='owner') club_ownership,
 (select count(*)::int from private.support_cases where assigned_to=$1 and status<>'resolved') assigned_support_cases,
 (select count(*)::int from private.connect_accounts where user_id=$1 and create_started_at is not null) payout_account_review,
 (select count(*)::int from public.bookings where $1 in(requester_id,practitioner_id,payer_id) and (status in('awaiting_payment','confirmed','awaiting_completion','disputed') or payment_status in('processing','review_required') or (payment_status='paid' and payout_status<>'paid'))) booking_obligations,
 (select count(*)::int from public.cases c where c.status<>'resolved' and (c.reporter_id=$1 or exists(select 1 from public.bookings b where b.id=c.booking_id and $1 in(b.requester_id,b.practitioner_id,b.payer_id)))) open_cases,
 (select count(*)::int from public.jobs where payer_id=$1 and owner_id<>$1 and status in('draft','awaiting_payment','open','reserved')) assigned_fixture_payments,
 (select count(*)::int from public.jobs where owner_id=$1 and status in('draft','awaiting_payment','open','reserved')) open_requests,
 (select count(*)::int from public.quotes q where practitioner_id=$1 and status in('pending','selected') and exists(select 1 from public.jobs j where j.id=q.job_id and j.status in('open','reserved'))) active_quotes,
 (select count(*)::int from public.applications where practitioner_id=$1 and status in('submitted','shortlisted')) active_applications,
 (select count(*)::int from private.payment_attempts a join public.bookings b on b.id=a.booking_id where $1 in(b.requester_id,b.practitioner_id,b.payer_id) and (a.status not in('succeeded','failed','canceled') or exists(select 1 from private.provider_refunds f where f.attempt_id=a.id and f.status not in('succeeded','failed','canceled')))) provider_finance, af.advert_payment_review, af.advert_refund_review, af.advert_event_review from private.advert_financial_holds($1) af`,
    [uid],
  );
  return {
    counts: row,
    retention_review_required: true,
    erasure_available: false,
  };
}
export async function deletionContext(db: DB, e: any, uid: string) {
  if (!deletionEvents.has(e.event_type)) return null;
  const r = await one(
    db,
    "select *,review_due_at<=clock_timestamp() is_due from private.deletion_requests where id=$1",
    [e.resource_id],
  );
  if (!r || r.version !== e.metadata?.version) return null;
  const expected =
    e.event_type === "account.deletion_cancelled"
      ? "cancelled"
      : e.event_type === "account.deletion_requested"
        ? "requested"
        : null;
  if (expected && r.status !== expected) return null;
  if (!expected && r.status === "cancelled") return null;
  const p = await one(
    db,
    "select is_admin from public.profiles where id=$1 and verification_status<>'suspended'",
    [uid],
  );
  if (!p || (uid !== r.user_id && !p.is_admin)) return null;
  if (
    e.event_type === "account.deletion_review_due" &&
    (uid === r.user_id || !p.is_admin || !r.is_due)
  )
    return null;
  const own = uid === r.user_id;
  return {
    href: own ? "/settings" : "/admin?tab=privacy",
    body: own
      ? r.status === "cancelled"
        ? "Your account deletion request was cancelled. Your account remains open."
        : "Your account deletion request is being reviewed. Check Preferences for its status and outstanding actions. Your account remains open; no data has been erased."
      : "An account deletion request needs review in Admin → Privacy. Review current obligations and retention before any erasure. No data has been erased.",
  };
}
export async function scheduleDeletionReviews() {
  await transaction(async (db) => {
    const due = await rows(
      db,
      "select r.* from private.deletion_requests r where status not in ('cancelled','closing','closed') and review_due_at<=clock_timestamp() and not exists(select 1 from private.schedule_receipts s where s.key='account.deletion_review_due:'||r.id||':'||r.version) order by review_due_at,id limit 100 for update skip locked",
    );
    for (const r of due) {
      const key = `account.deletion_review_due:${r.id}:${r.version}`;
      const inserted = await one(
        db,
        "insert into private.schedule_receipts(key) values($1) on conflict do nothing returning key",
        [key],
      );
      if (inserted)
        await emit(
          db,
          "account.deletion_review_due",
          "deletion_request",
          r.id,
          null,
          (await admins(db)).filter((id) => id !== r.user_id),
          { version: r.version },
        );
    }
  });
}
