import { send } from "@vercel/queue";
import type { DB } from "./db.ts";
import type { Job } from "./serverless-jobs.ts";

// Each five-minute slot has one successor. The daily recovery cron can also
// re-seed this chain. No recipient, ticket, password or message enters Queue.
export function reminderSlot(now: number) {
  const slot = Math.floor(now / 300000) + 1;
  return {
    idempotencyKey: "reminders-" + slot,
    delaySeconds: Math.max(1, Math.ceil((slot * 300000 - now) / 1000)),
    retentionSeconds: 900,
  };
}

export async function scheduleNextReminder() {
  await send("pitchside-work", "reminders", reminderSlot(Date.now()));
}

// Work may outlive the original mutation: fanout is paged and SMTP processes
// three claims at a time. Recheck the durable queues after each bounded batch.
// A future retry or abandoned lease is picked up by the next reminder sweep.
export async function wakePendingMail(db: DB, completed: Job) {
  const { rows } = await db.query(`
    select
      exists(select 1 from private.outbox where queue_scope is null and processed_at is null
        and dead_lettered_at is null and next_attempt_at<=now())
      or exists(select 1 from private.deliveries where email_provider='smtp'
        and email_queue_scope is null and channel='email' and
        ((status='queued' and next_attempt_at<=now() and attempts-email_capacity_deferrals<6)
        or (status='sending' and lease_expires_at<=now()))) as events,
      exists(select 1 from private.auth_email_jobs j join private.auth_email_deliveries d on d.job_id=j.id
        where j.provider='smtp' and j.expires_at>now() and j.next_attempt_at<=now()
        and (d.status='queued' or (d.status='sending' and j.lease_expires_at<=now()))
        and (j.lease_expires_at is null or j.lease_expires_at<=now())) as auth,
      exists(select 1 from private.guest_support_challenges where
        (mail_status='queued' and next_attempt_at<=now() and mail_attempts<6 and expires_at>now())
        or (mail_status='sending' and lease_expires_at<=now()))
      or exists(select 1 from private.guest_support_deliveries where
        (status='queued' and next_attempt_at<=now() and attempts<6 and expires_at>now())
        or (status='sending' and lease_expires_at<=now())) as guest
  `);
  const now = Date.now();
  for (const name of ["auth", "events", "guest"] as const) {
    if (!rows[0][name]) continue;
    // Limit duplicate wake-ups from simultaneous workers. Avoid polling a
    // locked claim in a tight loop if another server owns the batch.
    const seconds = completed === name ? 5 : 2;
    await send("pitchside-work", name, {
      delaySeconds: seconds,
      idempotencyKey: "pending-" + name + "-" + Math.floor(now / 2000),
      retentionSeconds: 600,
    });
  }
}
