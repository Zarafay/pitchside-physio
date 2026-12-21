import { z } from "zod";
import { one, rows, ensure, type DB } from "./db.ts";
import { eligible, parties } from "./domain.ts";
import { completionAuthority } from "./completion-authority.ts";
import { emit, audit } from "./events.ts";
import type { User } from "./auth.ts";
import { provisionalPolicy as policy } from "@pitchside/contracts/policies";
import { rescheduleProjection } from "./reschedule-lifecycle.ts";

export const bookingDetailsInput = z
  .object({
    title: z.string().trim().min(6).max(160),
    sport: z.enum([
      "Gaelic football",
      "Hurling",
      "Camogie",
      "Soccer",
      "Rugby",
      "Athletics",
      "Other",
    ]),
    county: z.string().trim().min(2).max(60),
    venue: z.string().trim().min(3).max(180),
    profession: z.string().trim().min(2).max(80),
    description: z.string().trim().min(10).max(5000),
    duties: z.array(z.string().trim().min(1).max(80)).max(20),
    equipment: z.string().trim().max(120),
    contact_name: z.string().trim().max(100),
    contact_phone: z.string().trim().max(40),
  })
  .strict();
export const detailProposalInput = z
  .object({
    command_id: z.string().uuid(),
    base_job_version: z.number().int().positive(),
    proposed: bookingDetailsInput,
  })
  .strict();
export const detailEvents = new Set([
  "booking.details_proposed",
  "booking.details_changed",
  "booking.details_declined",
  "booking.details_withdrawn",
  "booking.details_expired",
]);
const detailStatus: Record<string, string> = {
  "booking.details_proposed": "pending",
  "booking.details_changed": "accepted",
  "booking.details_declined": "declined",
  "booking.details_withdrawn": "withdrawn",
  "booking.details_expired": "expired",
};

async function emitBookingDetails(
  db: DB,
  b: any,
  r: any,
  event: string,
  actor: string | null,
) {
  await emit(
    db,
    event,
    "booking_detail_change",
    r.id,
    actor,
    await parties(db, b),
  );
  await audit(db, actor, event, b.id, {
    proposal_id: r.id,
    base_job_version: r.base_job_version,
  });
}
export async function expireBookingDetails(db: DB, b: any) {
  const pending = await rows(
    db,
    `select r.*,private.booking_detail_inactive(r.id) inactive_reason
    from private.booking_detail_changes r where r.booking_id=$1 and r.status='pending' for update`,
    [b.id],
  );
  for (const r of pending) {
    if (!r.inactive_reason) continue;
    await db.query(
      "update private.booking_detail_changes set status='expired',responded_at=clock_timestamp(),expiry_reason=$2 where id=$1",
      [r.id, r.inactive_reason],
    );
    await emitBookingDetails(db, b, r, "booking.details_expired", null);
  }
}
export async function expireDetailChanges(db: DB) {
  // Filter before the batch limit, so healthy proposals cannot starve due ones.
  const bs = await rows(
    db,
    `select b.*,j.organisation_id from public.bookings b join public.jobs j on j.id=b.job_id
    where exists(select 1 from private.booking_detail_changes r where r.booking_id=b.id and r.status='pending' and private.booking_detail_inactive(r.id) is not null)
    order by b.id for update of b skip locked limit 100`,
  );
  for (const b of bs) await expireBookingDetails(db, b);
}
async function lockAuthority(db: DB, b: any, u: User) {
  ensure(
    !u.admin_mfa_required &&
      (u.id === b.practitioner_id || u.id === b.requester_id),
    403,
    "Only the original requester and booked practitioner can agree a detail change.",
  );
  const ps = await rows(
    db,
    "select * from public.profiles where id=any($1::uuid[]) order by id for share",
    [[b.requester_id, b.practitioner_id]],
  );
  ensure(
    ps.length === 2 &&
      ps.every(
        (p) =>
          p.account_state === "active" && p.verification_status !== "suspended",
      ),
    409,
    "Both booking parties must still have active accounts.",
  );
  ensure(
    await completionAuthority(db, b, b.requester_id, true),
    409,
    "The original requester no longer has authority for this club.",
  );
  return ps.find((p) => p.id === b.practitioner_id) as User;
}
export async function createDetailProposal(
  db: DB,
  b: any,
  u: User,
  input: z.infer<typeof detailProposalInput>,
) {
  const data = detailProposalInput.parse(input);
  const j = await one(db, "select * from public.jobs where id=$1 for update", [
    b.job_id,
  ]);
  await lockAuthority(db, b, u);
  const prior = await one(
    db,
    `select *,booking_id=$3 and base_job_version=$4 and proposed=$5::jsonb same_command
    from private.booking_detail_changes where proposer_id=$1 and command_id=$2`,
    [
      u.id,
      data.command_id,
      b.id,
      data.base_job_version,
      JSON.stringify(data.proposed),
    ],
  );
  if (prior) {
    ensure(
      prior.same_command,
      409,
      "This request ID was already used for different details. Reload before creating another proposal.",
    );
    return { id: prior.id, status: prior.status, replayed: true };
  }
  await expireBookingDetails(db, b);
  ensure(
    !(await one(
      db,
      `select 1 from (${rescheduleProjection}) r where r.booking_id=$1 and r.status='pending' and r.inactive_reason is null`,
      [b.id],
    )),
    409,
    "Resolve the proposed time change before proposing different booking details.",
  );
  ensure(
    b.status === "confirmed" &&
      b.payment_status === "paid" &&
      b.identity_revealed_at,
    409,
    "Only a confirmed, paid booking can be changed.",
  );
  ensure(
    j.version === data.base_job_version,
    409,
    "The booking changed. Reload and review its current details.",
  );
  ensure(
    !(await one(
      db,
      "select 1 from private.replacement_requests where (job_id=$1 or original_booking_id=$2) and status in('open','confirmed')",
      [b.job_id, b.id],
    )),
    409,
    "Linked replacement cover must keep the agreed fixture details.",
  );
  ensure(
    !(await one(
      db,
      "select 1 from private.booking_detail_changes where booking_id=$1 and status='pending'",
      [b.id],
    )),
    409,
    "Respond to or withdraw the existing details proposal first.",
  );
  const state = await one(
    db,
    `select private.booking_detail_snapshot($1) original,
    private.booking_detail_snapshot($1)=$2::jsonb unchanged,
    least(clock_timestamp()+($3*interval '1 hour'),$4::timestamptz) expires_at,
    clock_timestamp()<$4::timestamptz future`,
    [
      j.id,
      JSON.stringify(data.proposed),
      policy.bookingDetailsResponseHours,
      b.starts_at,
    ],
  );
  ensure(
    state.future && !state.unchanged,
    409,
    state.unchanged
      ? "Change at least one detail before proposing."
      : "Arrival time has already been reached.",
  );
  const r = await one(
    db,
    `insert into private.booking_detail_changes(booking_id,proposer_id,command_id,base_job_version,base_schedule_version,original,proposed,expires_at,policy_version)
    values($1,$2,$3,$4,$5,$6,$7,$8,$9) returning *`,
    [
      b.id,
      u.id,
      data.command_id,
      j.version,
      b.schedule_version,
      JSON.stringify(state.original),
      JSON.stringify(data.proposed),
      state.expires_at,
      policy.bookingDetailsPolicyVersion,
    ],
  );
  ensure(
    !(
      await one(db, "select private.booking_detail_inactive($1) reason", [r.id])
    ).reason,
    409,
    "The booking or authority to agree has changed.",
  );
  await emitBookingDetails(db, b, r, "booking.details_proposed", u.id);
  return { id: r.id, status: r.status, expires_at: r.expires_at };
}
export async function respondDetailProposal(
  db: DB,
  b: any,
  u: User,
  id: string,
  action: "accept" | "decline" | "withdraw",
) {
  const j = await one(db, "select * from public.jobs where id=$1 for update", [
    b.job_id,
  ]);
  const p = await lockAuthority(db, b, u);
  await expireBookingDetails(db, b);
  const r = await one(
    db,
    "select * from private.booking_detail_changes where id=$1 and booking_id=$2 for update",
    [id, b.id],
  );
  ensure(r, 404, "Details proposal not found.");
  ensure(
    action === "withdraw" ? r.proposer_id === u.id : r.proposer_id !== u.id,
    403,
    action === "withdraw"
      ? "Only the proposer can withdraw."
      : "The other booking party must respond.",
  );
  const status =
    action === "accept"
      ? "accepted"
      : action === "decline"
        ? "declined"
        : "withdrawn";
  if (r.status === status && r.responder_id === u.id)
    return { ok: true, replayed: true };
  if (r.status === "expired") return { expired: true };
  ensure(
    r.status === "pending",
    409,
    "This proposal has already been resolved.",
  );
  if (action === "accept") {
    ensure(
      await eligible(db, p, { ...j, ...r.proposed }),
      409,
      "The practitioner is not eligible for the proposed cover. Decline or withdraw and arrange suitable cover.",
    );
  }
  // Recheck real database time after any authority/eligibility waits.
  if (
    (await one(db, "select private.booking_detail_inactive($1) reason", [r.id]))
      .reason
  ) {
    await expireBookingDetails(db, b);
    return { expired: true };
  }
  if (action === "accept") {
    const v = bookingDetailsInput.parse(r.proposed);
    await db.query(
      `update public.jobs set title=$2,sport=$3,county=$4,venue=$5,profession=$6,description=$7,duties=$8,equipment=$9,contact_name=$10,contact_phone=$11,
      venue_latitude=case when venue is distinct from $5 or county is distinct from $4 then null else venue_latitude end,
      venue_longitude=case when venue is distinct from $5 or county is distinct from $4 then null else venue_longitude end,
      version=version+1 where id=$1`,
      [
        j.id,
        v.title,
        v.sport,
        v.county,
        v.venue,
        v.profession,
        v.description,
        v.duties,
        v.equipment,
        v.contact_name,
        v.contact_phone,
      ],
    );
  }
  await db.query(
    "update private.booking_detail_changes set status=$2,responder_id=$3,responded_at=clock_timestamp() where id=$1",
    [r.id, status, u.id],
  );
  await emitBookingDetails(
    db,
    b,
    r,
    action === "accept"
      ? "booking.details_changed"
      : action === "decline"
        ? "booking.details_declined"
        : "booking.details_withdrawn",
    u.id,
  );
  return { ok: true };
}
export async function bookingDetailsView(db: DB, b: any, u: User) {
  if (
    !(
      await one(db, "select private.can_read_booking_details($1,$2) allowed", [
        b.id,
        u.id,
      ])
    ).allowed
  )
    return null;
  const j = await one(
    db,
    "select version,private.booking_detail_snapshot(id) details from public.jobs where id=$1",
    [b.job_id],
  );
  const history = await rows(
    db,
    `select id,proposer_id=$2 proposed_by_you,original,proposed,
    case when status='pending' and private.booking_detail_inactive(id) is not null then 'expired' else status end status,
    created_at,expires_at,responded_at,base_job_version,expiry_reason,policy_version
    from private.booking_detail_changes where booking_id=$1 order by created_at desc,id desc`,
    [b.id, u.id],
  );
  const canAct =
    !u.admin_mfa_required &&
    (await completionAuthority(db, b, b.requester_id)) &&
    (u.id === b.practitioner_id || (await completionAuthority(db, b, u.id)));
  const pendingTime = await one(
    db,
    `select 1 from (${rescheduleProjection}) r where r.booking_id=$1 and r.status='pending' and r.inactive_reason is null`,
    [b.id],
  );
  const available = !!(await one(
    db,
    `select 1 from public.bookings where id=$1 and status='confirmed' and payment_status='paid' and starts_at>clock_timestamp()
    and not exists(select 1 from private.replacement_requests where (job_id=$2 or original_booking_id=$1) and status in('open','confirmed'))
    and not exists(select 1 from public.profiles where id=any($3::uuid[]) and (account_state<>'active' or verification_status='suspended'))`,
    [b.id, b.job_id, [b.requester_id, b.practitioner_id]],
  ));
  return {
    current: j.details,
    version: j.version,
    can_propose:
      canAct &&
      available &&
      !pendingTime &&
      !history.some((r) => r.status === "pending"),
    history: history.map((r) => ({
      ...r,
      can_respond:
        canAct && available && r.status === "pending" && !r.proposed_by_you,
      can_withdraw:
        canAct && available && r.status === "pending" && r.proposed_by_you,
    })),
  };
}
export async function bookingDetailNoticeContext(db: DB, e: any, uid: string) {
  if (
    !detailEvents.has(e.event_type) ||
    !(
      await one(
        db,
        "select private.can_read_booking_detail_notice($1,$2) allowed",
        [e.id, uid],
      )
    ).allowed
  )
    return null;
  const r = await one(
    db,
    "select *,private.booking_detail_inactive(id) inactive_reason from private.booking_detail_changes where id=$1",
    [e.resource_id],
  );
  if (
    r.status !== detailStatus[e.event_type] ||
    (r.status === "pending" && r.inactive_reason)
  )
    return null;
  const body =
    r.status === "pending"
      ? "A change to your booking details has been proposed. Open the booking to compare the original and proposed details and review the response deadline. The current arrangements stay in place until the other party accepts."
      : r.status === "accepted"
        ? "Both booking parties agreed a change to the booking details. Open the booking to review the agreement history and current arrangements. This agreement does not change the fee or booking time."
        : `The proposed booking detail change was ${r.status}. This proposal did not change your agreed arrangements. Open the booking for the history and current details.`;
  return { href: `/bookings/${r.booking_id}`, body };
}
