import { one, ensure, type DB } from "./db.ts";
import { emit } from "./events.ts";
import { parties } from "./domain.ts";
import { provisionalPolicy } from "@pitchside/contracts/policies";

// Caller owns booking then case locks and commits settlement, case resolution,
// immutable decision and notification together. No resolution narrative in events.
export async function recordCaseDecision(
  db: DB,
  c: any,
  b: any,
  actor: string,
  decision: "cancel_refund" | "resume",
) {
  const current = await one(
    db,
    "select status,review_version,category,booking_id from public.cases where id=$1",
    [c.id],
  );
  ensure(
    current?.status === "resolved" &&
      current.booking_id === b.id &&
      current.review_version === c.review_version &&
      current.category === c.category &&
      b.payment_provider === "local_simulator",
    409,
    "Case decision state changed.",
  );
  await db.query(
    `insert into private.case_decisions(case_id,booking_id,category,decision,review_version,actor_id,policy_version,settlement_mode)
 values($1,$2,$3,$4,$5,$6,$7,'local_simulator')`,
    [
      c.id,
      b.id,
      c.category,
      decision,
      c.review_version,
      actor,
      provisionalPolicy.version,
    ],
  );
  await emit(
    db,
    c.category === "cancellation" ? "cancellation.decided" : "dispute.resolved",
    "booking",
    b.id,
    actor,
    await parties(db, b),
    { case_id: c.id, review_version: c.review_version },
  );
}
export function isCaseDecisionEvent(e: any) {
  return (
    e.event_type === "cancellation.decided" ||
    (e.event_type === "dispute.resolved" &&
      Object.hasOwn(e.metadata ?? {}, "case_id"))
  );
}
export async function caseDecisionContext(db: DB, e: any, uid: string) {
  if (
    e.resource_type !== "booking" ||
    !e.recipient_ids.includes(uid) ||
    typeof e.metadata?.case_id !== "string" ||
    !Number.isInteger(e.metadata.review_version)
  )
    return null;
  // A malformed internal event must fail closed rather than cast arbitrary input.
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      e.metadata.case_id,
    )
  )
    return null;
  const r = await one(
    db,
    `select d.*,c.status,c.review_version current_review_version,b.requester_id,b.practitioner_id,b.payer_id,b.job_id
 from private.case_decisions d join public.cases c on c.id=d.case_id and c.booking_id=d.booking_id join public.bookings b on b.id=d.booking_id
 where d.case_id=$1 and d.booking_id=$2`,
    [e.metadata.case_id, e.resource_id],
  );
  if (
    !r ||
    r.status !== "resolved" ||
    r.current_review_version !== r.review_version ||
    r.review_version !== e.metadata.review_version ||
    e.event_type !==
      (r.category === "cancellation"
        ? "cancellation.decided"
        : "dispute.resolved")
  )
    return null;
  if (
    !(await one(
      db,
      "select 1 from public.profiles where id=$1 and account_state='active' and verification_status<>'suspended'",
      [uid],
    )) ||
    !(await parties(db, r)).includes(uid)
  )
    return null;
  const outcome =
    r.decision === "cancel_refund"
      ? "The booking was cancelled after review."
      : "The booking was resumed after review.";
  const intro =
    r.category === "cancellation"
      ? r.decision === "cancel_refund"
        ? "Your cancellation request was approved."
        : "Your cancellation request was not approved."
      : "The review of your booking is complete.";
  return {
    href: `/bookings/${r.booking_id}`,
    body: `${intro} ${outcome} Open the booking for the current cover and payment status. This decision used local simulated settlement.`,
  };
}
