import { reviewPractitionerBookings } from "./booking-eligibility.ts";
import { one, rows, ensure, type DB } from "./db.ts";
import { parties, eligible, uuid } from "./domain.ts";
import { completionAuthority } from "./completion-authority.ts";
import { emit, audit } from "./events.ts";
import { provisionalPolicy as policy } from "@pitchside/contracts/policies";
import type { User } from "./auth.ts";

export const rescheduleEvents = new Set([
  "reschedule.proposed",
  "reschedule.accepted",
  "reschedule.declined",
  "reschedule.expired",
]);
// Shared SQL is evaluated against database time, including after waiting on a
// booking lock. Creation, response and expiry always lock booking before proposal.
export const rescheduleInvalidReasonSQL = `case
 when b.status<>'confirmed' or b.payment_status<>'paid' or b.schedule_version<>r.base_schedule_version
   or b.starts_at<>r.original_arrival_at or j.arrival_at<>r.original_arrival_at or j.starts_at<>r.original_starts_at
   or exists(select 1 from private.replacement_requests x where (x.job_id=b.job_id or x.original_booking_id=b.id) and x.status in('open','confirmed')) then 'booking_changed'
 when r.proposer_id not in(b.requester_id,b.practitioner_id)
   or exists(select 1 from public.profiles p where p.id in(b.requester_id,b.practitioner_id) and (p.account_state<>'active' or p.verification_status='suspended'))
   or (j.organisation_id is not null and not exists(select 1 from public.memberships m where m.organisation_id=j.organisation_id and m.user_id=b.requester_id and m.role in('owner','manager'))) then 'authority_changed'
 when r.expires_at<=clock_timestamp() then 'deadline' else null end`;
export const rescheduleProjection = `select r.*,${rescheduleInvalidReasonSQL} as inactive_reason
 from public.reschedule_requests r join public.bookings b on b.id=r.booking_id join public.jobs j on j.id=b.job_id`;

export async function expireBookingProposals(db: DB, b: any) {
  const pending = await rows(
    db,
    `${rescheduleProjection} where r.booking_id=$1 and r.status='pending' for update of r`,
    [b.id],
  );
  for (const r of pending) {
    if (!r.inactive_reason) continue;
    await db.query(
      "update public.reschedule_requests set status='expired',responded_at=clock_timestamp(),expiry_reason=$2 where id=$1",
      [r.id, r.inactive_reason],
    );
    await emit(
      db,
      "reschedule.expired",
      "booking",
      b.id,
      null,
      await parties(db, b),
      {
        proposal_id: r.id,
        proposal_version: r.proposal_version,
        schedule_version: b.schedule_version,
      },
    );
    await audit(db, null, "reschedule.expired", b.id, {
      proposal_id: r.id,
      reason: r.inactive_reason,
    });
  }
}
export async function expireReschedules(db: DB, bookingId?: string) {
  const bookings = await rows(
    db,
    `select b.* from public.bookings b join public.jobs j on j.id=b.job_id
 where ($1::uuid is null or b.id=$1) and exists(select 1 from public.reschedule_requests r where r.booking_id=b.id and r.status='pending' and (${rescheduleInvalidReasonSQL}) is not null)
 order by b.id for update of b skip locked limit 100`,
    [bookingId || null],
  );
  for (const b of bookings) await expireBookingProposals(db, b);
}
export async function createProposal(
  db: DB,
  b: any,
  u: User,
  starts: string,
  ends: string,
) {
  ensure(
    (b.practitioner_id === u.id ||
      (await completionAuthority(db, b, u.id, true))) &&
      b.status === "confirmed" &&
      b.payment_status === "paid",
    409,
    "Only confirmed booking parties may propose a new time.",
  );
  ensure(
    !(await one(
      db,
      "select 1 from private.replacement_requests where (job_id=$1 or original_booking_id=$2) and status in('open','confirmed')",
      [b.job_id, b.id],
    )),
    409,
    "Linked replacement cover keeps the original fixture schedule.",
  );
  await expireBookingProposals(db, b);
  ensure(
    !(await one(
      db,
      "select 1 from private.booking_detail_changes where booking_id=$1 and status='pending' and private.booking_detail_inactive(id) is null",
      [b.id],
    )),
    409,
    "Resolve the proposed details change before proposing a different time.",
  );
  ensure(
    !(await one(
      db,
      "select 1 from public.reschedule_requests where booking_id=$1 and status='pending'",
      [b.id],
    )),
    409,
    "Respond to the existing proposal first.",
  );
  const timing = (await one(
    db,
    `select j.starts_at::text original_starts_at,b.starts_at::text original_arrival_at,
 ($2::timestamptz-(j.starts_at-j.arrival_at))::text as proposed_arrival_at,
 least(clock_timestamp()+($3*interval '1 hour'),b.starts_at,$2::timestamptz-(j.starts_at-j.arrival_at))::text expires_at,
 clock_timestamp() as db_now from public.bookings b join public.jobs j on j.id=b.job_id where b.id=$1`,
    [b.id, starts, policy.rescheduleResponseHours],
  ))!;
  ensure(
    new Date(timing.expires_at) > timing.db_now &&
      new Date(ends) > new Date(starts),
    409,
    "Both original and proposed arrival must still be in the future.",
  );
  const r = (await one(
    db,
    `insert into public.reschedule_requests(booking_id,proposer_id,starts_at,ends_at,proposal_version,base_schedule_version,original_arrival_at,original_starts_at,proposed_arrival_at,expires_at,policy_version)
 values($1,$2,$3,$4,(select coalesce(max(proposal_version),0)+1 from public.reschedule_requests where booking_id=$1),$5,$6,$7,$8,$9,$10) returning *`,
    [
      b.id,
      u.id,
      starts,
      ends,
      b.schedule_version,
      timing.original_arrival_at,
      timing.original_starts_at,
      timing.proposed_arrival_at,
      timing.expires_at,
      policy.version,
    ],
  ))!;
  ensure(
    !(await one(db, `${rescheduleProjection} where r.id=$1`, [r.id]))
      ?.inactive_reason,
    409,
    "The booking or authority to agree has changed.",
  );
  await emit(
    db,
    "reschedule.proposed",
    "booking",
    b.id,
    u.id,
    await parties(db, b),
    {
      proposal_id: r.id,
      proposal_version: r.proposal_version,
      schedule_version: b.schedule_version,
    },
  );
  await audit(db, u.id, "reschedule.proposed", b.id, { proposal_id: r.id });
  return { ok: true, id: r.id, expires_at: r.expires_at };
}

// Caller has authenticated the other party and acquired the booking lock.
// A returned expired outcome must be committed before HTTP 409 is sent.
export async function respondProposal(
  db: DB,
  b: any,
  id: string,
  u: User,
  accept: boolean,
) {
  await expireBookingProposals(db, b);
  const r = await one(
    db,
    "select * from public.reschedule_requests where id=$1 and booking_id=$2 for update",
    [id, b.id],
  );
  ensure(r, 404, "Proposal not found.");
  if (r.status === "expired") return { expired: true };
  ensure(
    r.status === "pending" && b.status === "confirmed",
    409,
    "This proposal is no longer active.",
  );
  if (accept) {
    const j = (await one(
      db,
      "select * from public.jobs where id=$1 for update",
      [b.job_id],
    ))!;
    const p = await one<User>(
      db,
      "select * from public.profiles where id=$1 for update",
      [b.practitioner_id],
    );
    ensure(
      p &&
        (await eligible(db, p, {
          ...j,
          starts_at: r.starts_at,
          arrival_at: r.proposed_arrival_at,
          ends_at: r.ends_at,
        })),
      409,
      "Eligibility or proposed time is no longer valid.",
    );
    // Eligibility checks may wait on another transaction. Check the real deadline
    // again before changing the confirmed reservation.
    if (
      (await one(
        db,
        "select clock_timestamp()>=expires_at expired from public.reschedule_requests where id=$1",
        [r.id],
      ))!.expired
    ) {
      await expireBookingProposals(db, b);
      return { expired: true };
    }
    await db.query(
      "update public.bookings b set starts_at=r.proposed_arrival_at,ends_at=r.ends_at,schedule_version=b.schedule_version+1 from public.reschedule_requests r where b.id=$1 and r.id=$2",
      [b.id, r.id],
    );
    await db.query(
      "update public.jobs j set starts_at=r.starts_at,arrival_at=r.proposed_arrival_at,ends_at=r.ends_at,end_estimated=false,version=j.version+1 from public.reschedule_requests r where j.id=$1 and r.id=$2",
      [b.job_id, r.id],
    );
  }
  if (accept) await reviewPractitionerBookings(db, b.practitioner_id, u.id);
  await db.query(
    "update public.reschedule_requests set status=$2,responded_at=clock_timestamp() where id=$1",
    [id, accept ? "accepted" : "declined"],
  );
  await emit(
    db,
    accept ? "reschedule.accepted" : "reschedule.declined",
    "booking",
    b.id,
    u.id,
    await parties(db, b),
    {
      proposal_id: id,
      proposal_version: r.proposal_version,
      schedule_version: b.schedule_version + (accept ? 1 : 0),
    },
  );
  await audit(
    db,
    u.id,
    accept ? "reschedule.accepted" : "reschedule.declined",
    b.id,
    { proposal_id: id },
  );
  return { ok: true };
}

const when = (d: any) =>
  new Intl.DateTimeFormat("en-IE", {
    timeZone: "Europe/Dublin",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(new Date(d));
export async function rescheduleContext(db: DB, e: any, recipient: string) {
  if (
    !uuid.safeParse(e.metadata?.proposal_id).success ||
    !e.recipient_ids.includes(recipient)
  )
    return null;
  const r = await one(
    db,
    `${rescheduleProjection} where r.id=$1 and r.booking_id=$2`,
    [e.metadata.proposal_id, e.resource_id],
  );
  if (
    !r ||
    r.proposal_version !== e.metadata.proposal_version ||
    r.status !== e.event_type.split(".")[1].replace("proposed", "pending")
  )
    return null;
  const b = await one(
    db,
    "select b.*,j.organisation_id,j.title,j.starts_at fixture_starts_at from public.bookings b join public.jobs j on j.id=b.job_id where b.id=$1",
    [r.booking_id],
  );
  if (
    !b ||
    b.schedule_version !== e.metadata.schedule_version ||
    b.payment_status !== "paid" ||
    !b.identity_revealed_at
  )
    return null;
  if (
    await one(
      db,
      "select 1 from public.reschedule_requests where booking_id=$1 and proposal_version>$2",
      [b.id, r.proposal_version],
    )
  )
    return null;
  if (r.status === "pending" && r.inactive_reason) return null;
  const p = await one(
    db,
    "select 1 from public.profiles where id=$1 and account_state='active' and verification_status<>'suspended'",
    [recipient],
  );
  if (!p) return null;
  const poster = await completionAuthority(db, b, recipient);
  const allowed =
    recipient === b.practitioner_id ||
    recipient === b.payer_id ||
    poster ||
    (b.organisation_id &&
      (await one(
        db,
        "select 1 from public.memberships where organisation_id=$1 and user_id=$2 and role in('owner','manager')",
        [b.organisation_id, recipient],
      )));
  if (!allowed) return null;
  const action =
    r.status === "pending"
      ? `Proposed fixture: ${when(r.starts_at)} – ${when(r.ends_at)}.\nProposed arrival: ${when(r.proposed_arrival_at)}.\nRespond by: ${when(r.expires_at)}.\n${recipient !== r.proposer_id && (poster || recipient === b.practitioner_id) ? "Review and accept or decline in the booking." : "The other booking party must accept before the deadline."} The confirmed booking time remains unchanged until acceptance.`
      : r.status === "accepted"
        ? `The proposed time was accepted. Current arrival: ${when(b.starts_at)}. Fixture start: ${when(b.fixture_starts_at)}. Finish: ${when(b.ends_at)}.`
        : r.status === "declined"
          ? "The proposal was declined. This decision did not change the confirmed booking time."
          : r.expiry_reason === "deadline"
            ? "The proposal expired without agreement. Expiry did not change the confirmed booking time. Open the booking for current arrangements or to propose another future time."
            : "The proposal is no longer active because the booking or authority to agree changed. No new time was accepted by this proposal. Open the booking to check current arrangements.";
  return {
    href: `/bookings/${b.id}`,
    body: `${b.title}\n\n${action}\nTimes shown in Europe/Dublin.`,
  };
}
