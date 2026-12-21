import { scheduleFlagReminders } from "./flag-notifications.ts";
import { scheduleSupportResponses } from "./support-response.ts";
import { withWorkerStage } from "./worker-failure.ts";
import { scheduleCaseEvidence } from "./case-evidence.ts";
import { maintainBookingEligibility } from "./booking-eligibility.ts";
import { enqueuePaymentCancellation } from "./payments/payment-cancellations.ts";
import { scheduleProviderDisputeDeadlines } from "./payments/provider-dispute-deadlines.ts";
import { expireDetailChanges } from "./booking-detail-changes.ts";
import { expireReschedules } from "./reschedule-lifecycle.ts";
import { scheduleDeletionReviews } from "./deletion-requests.ts";
import { scheduleUnfilledFixtures } from "./unfilled-fixtures.ts";
import { expireAccountExports } from "./account-export.ts";
import { maintainOwnership } from "./ownership-lifecycle.ts";
import { scheduleAdvertReminders } from "./advert-lifecycle.ts";
import { maintainStaffInvitations } from "./staff-invitation-notifications.ts";
import { maintainInvitations } from "./invitation-lifecycle.ts";
import { transaction, rows, one, type DB } from "./db.ts";
import { emit, admins } from "./events.ts";
import { expirePayerRequests } from "./routes-payers.ts";
import { parties, jobManagers } from "./domain.ts";
import {
  bookingNotificationPhase,
  scheduledBookingProjection,
} from "./booking-notifications.ts";
import { scheduleCredentials } from "./credential-notifications.ts";

export async function scheduleBookingNotifications(db: DB, bookingId?: string) {
  const bookings = await rows(
    db,
    `${scheduledBookingProjection}
    where b.status in ('confirmed','awaiting_completion') and b.payment_status='paid'
    and ($1::uuid is null or b.id=$1) for update of b skip locked`,
    [bookingId || null],
  );
  for (const b of bookings) {
    const phase = bookingNotificationPhase(b, b.db_now);
    if (!phase) continue;
    if (phase.type !== "booking.reminder" && b.status === "confirmed")
      await db.query(
        "update public.bookings set status='awaiting_completion' where id=$1",
        [b.id],
      );
    // Preserve the receipt of the earlier single 24-hour implementation.
    if (
      phase.hours === 24 &&
      (await one(db, "select 1 from private.schedule_receipts where key=$1", [
        `booking.reminder:${b.id}:${b.schedule_version}`,
      ]))
    )
      continue;
    const key = `${phase.type}:${b.id}:${b.schedule_version}${phase.hours ? `:${phase.hours}h` : ""}`;
    const receipt = await one(
      db,
      "insert into private.schedule_receipts(key) values($1) on conflict do nothing returning key",
      [key],
    );
    if (!receipt) continue;
    const recipients =
      phase.type === "booking.reminder"
        ? await parties(db, b, false)
        : phase.type === "booking.nonresponse_escalated"
          ? [b.requester_id, b.practitioner_id, ...(await admins(db))]
          : [b.requester_id];
    await emit(db, phase.type, "booking", b.id, null, recipients, {
      schedule_version: b.schedule_version,
      ...(phase.hours ? { reminder_hours: phase.hours } : {}),
    });
  }
}
export async function schedule() {
  await withWorkerStage("moderation-flag-deadlines", () =>
    transaction(scheduleFlagReminders),
  );
  await withWorkerStage("support-response-deadlines", () =>
    transaction(scheduleSupportResponses),
  );
  await withWorkerStage("provider-dispute-deadlines", () =>
    transaction(scheduleProviderDisputeDeadlines),
  );
  await withWorkerStage("case-evidence-deadlines", () =>
    transaction(scheduleCaseEvidence),
  );
  await withWorkerStage("booking-and-opportunity-transaction", () =>
    transaction(async (db) => {
      await withWorkerStage("payment-reservation-expiry", async () => {
        const expired = await rows(
          db,
          "select * from public.bookings where status='awaiting_payment' and reserved_until<now() for update skip locked",
        );
        for (const b of expired) {
          await db.query(
            "update public.bookings set status='cancelled',payment_status=case when payment_status='review_required' then payment_status else 'failed' end where id=$1",
            [b.id],
          );
          await db.query(
            "update public.jobs set status='open' where id=$1 and status='reserved'",
            [b.job_id],
          );
          await db.query(
            "update public.quotes set status='pending' where id=$1 and status='selected'",
            [b.quote_id],
          );
          await enqueuePaymentCancellation(db, b.id);
          await emit(
            db,
            "quote.selection_expired",
            "booking",
            b.id,
            null,
            await parties(db, b),
          );
        }
      });
      await withWorkerStage("reschedule-expiry", async () => {
        await expireReschedules(db);
        await expireDetailChanges(db);
      });
      await withWorkerStage("booking-notices", () =>
        scheduleBookingNotifications(db),
      );
      await withWorkerStage("credential-notices", () =>
        scheduleCredentials(db),
      );
      await withWorkerStage("opportunity-expiry", () =>
        expireOpportunities(db),
      );
      await withWorkerStage("unfilled-fixtures", () =>
        scheduleUnfilledFixtures(db),
      );
      await withWorkerStage("advert-reminders", () =>
        scheduleAdvertReminders(db),
      );
    }),
  );
  await withWorkerStage("booking-eligibility", maintainBookingEligibility);
  await withWorkerStage("payer-request-expiry", expirePayerRequests);
  await withWorkerStage("invitation-maintenance", async () => {
    await maintainInvitations();
    await maintainStaffInvitations();
  });
  await withWorkerStage("ownership-maintenance", maintainOwnership);
  await withWorkerStage("account-export-expiry", () =>
    transaction(expireAccountExports),
  );
  await withWorkerStage("account-deletion-reviews", scheduleDeletionReviews);
}

export async function expireOpportunities(db: DB, jobId?: string) {
  const jobs = await rows(
    db,
    `select * from public.jobs where status='open'
    and (case when cover_type='fixture' then starts_at else application_deadline end)<=clock_timestamp()
    and ($1::uuid is null or id=$1) for update skip locked`,
    [jobId || null],
  );
  for (const j of jobs) {
    await db.query("update public.jobs set status='expired' where id=$1", [
      j.id,
    ]);
    const applicants =
      j.cover_type === "fixture"
        ? []
        : await rows(
            db,
            "select practitioner_id from public.applications where job_id=$1 and status in ('submitted','shortlisted')",
            [j.id],
          );
    await emit(
      db,
      j.cover_type === "fixture" ? "job.expired_unfilled" : "advert.expired",
      "job",
      j.id,
      null,
      [
        ...(await jobManagers(db, j)),
        ...applicants.map((a) => a.practitioner_id),
      ],
      j.cover_type === "fixture"
        ? {}
        : {
            advert_cycle: j.advert_cycle,
            application_deadline: new Date(
              j.application_deadline,
            ).toISOString(),
          },
    );
  }
}
