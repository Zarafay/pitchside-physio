import { one, type DB } from "./db.ts";
import { completionAuthority } from "./completion-authority.ts";
import { provisionalPolicy as policy } from "@pitchside/contracts/policies";

export const scheduledBookingTypes = new Set([
  "booking.reminder",
  "booking.completion_requested",
  "booking.completion_reminder",
  "booking.nonresponse_escalated",
]);

// Choose only the currently useful window, never a burst of missed reminders
// after downtime or a booking made shortly before arrival. All time is DB time.
export function bookingNotificationPhase(b: any, now: Date) {
  if (
    b.payment_status !== "paid" ||
    b.has_open_case ||
    !["confirmed", "awaiting_completion"].includes(b.status)
  )
    return null;
  const hour = 3600000;
  const afterEnd = (+now - +new Date(b.ends_at)) / hour;
  if (afterEnd >= 0) {
    return {
      type:
        afterEnd >= policy.completionReviewHours
          ? "booking.nonresponse_escalated"
          : afterEnd >= policy.completionReminderHours
            ? "booking.completion_reminder"
            : "booking.completion_requested",
      hours: null,
    };
  }
  const untilArrival = (+new Date(b.arrival_at) - +now) / hour;
  if (b.status !== "confirmed" || untilArrival <= 0) return null;
  const hours = [...policy.bookingReminderHours]
    .sort((a, b) => a - b)
    .find((h) => untilArrival <= h);
  return hours === undefined ? null : { type: "booking.reminder", hours };
}

export const scheduledBookingProjection = `select b.*,j.title,j.venue,j.county,j.arrival_at,j.starts_at as fixture_starts_at,j.end_estimated,j.duties,j.equipment,j.organisation_id,
  exists(select 1 from public.cases c where c.booking_id=b.id and c.status<>'resolved') as has_open_case,
  clock_timestamp() as db_now from public.bookings b join public.jobs j on j.id=b.job_id`;

const format = (value: string | Date) =>
  new Intl.DateTimeFormat("en-IE", {
    timeZone: "Europe/Dublin",
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(new Date(value));

// Shared by fanout and email dispatch so a delayed event cannot revive an old
// schedule, send a completion prompt to a practitioner, or survive a dispute.
export async function scheduledBookingContext(
  db: DB,
  event: any,
  recipient: string,
) {
  if (!scheduledBookingTypes.has(event.event_type)) return null;
  const b = await one(db, `${scheduledBookingProjection} where b.id=$1`, [
    event.resource_id,
  ]);
  if (!b || b.schedule_version !== event.metadata?.schedule_version)
    return null;
  const phase = bookingNotificationPhase(b, b.db_now);
  if (
    !phase ||
    phase.type !== event.event_type ||
    (phase.type === "booking.reminder" &&
      phase.hours !== (event.metadata?.reminder_hours ?? 24))
  )
    return null;
  let allowed = await completionAuthority(db, b, recipient);
  if (phase.type === "booking.reminder")
    allowed ||=
      recipient === b.practitioner_id ||
      !!(
        b.organisation_id &&
        (await one(
          db,
          "select 1 from public.memberships where organisation_id=$1 and user_id=$2 and role in ('owner','manager')",
          [b.organisation_id, recipient],
        ))
      );
  if (phase.type === "booking.nonresponse_escalated")
    allowed ||=
      recipient === b.practitioner_id ||
      !!(await one(
        db,
        "select 1 from public.profiles where id=$1 and is_admin",
        [recipient],
      ));
  if (!allowed) return null;
  const context = `${b.title}\nVenue: ${b.venue}, ${b.county}\nArrival: ${format(b.arrival_at)}\nFixture: ${format(b.fixture_starts_at)} – ${format(b.ends_at)}${b.end_estimated ? " (estimated end)" : ""}\nAll times Europe/Dublin.`;
  let action: string;
  if (phase.type === "booking.reminder") {
    const instructions = [
      b.duties?.length ? `Duties: ${b.duties.join("; ")}` : "",
      b.equipment ? `Equipment: ${b.equipment}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    action = `${instructions}\nCheck your booking for the latest arrangements before travelling.`;
  } else if (phase.type === "booking.nonresponse_escalated") {
    action =
      "Completion confirmation is overdue and has been flagged for administrator review. This does not confirm that cover was provided or release a payout. The requester can confirm completion or either party can report a problem from the booking.";
  } else {
    action =
      "The scheduled fixture has ended. Please confirm only if cover was provided, or report a problem from your booking. This reminder does not confirm completion or release a payout.";
  }
  return { body: `${context}\n\n${action}` };
}
