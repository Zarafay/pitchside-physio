import { expect } from "vitest";
import { pool, one } from "../../apps/api/src/db.ts";
import { processEvents, deliverEmails } from "../../apps/api/src/events.ts";
import { findLocalCapture } from "../../apps/api/src/email-evidence.ts";

/** A maintenance batch need not own this delivery: the embedded worker may be
 * processing it concurrently. Require its committed acceptance AND exact local
 * capture, never just a completed batch, title match or elapsed sleep. */
export async function waitForNotificationCapture(
  eventId: string,
  userId: string,
) {
  let found: { delivery: any; captureId: string } | undefined;
  await expect
    .poll(
      async () => {
        await processEvents();
        await deliverEmails();
        const d = await one(
          pool,
          `select d.*,n.body,n.href from private.deliveries d
      join public.notifications n on n.id=d.notification_id
      where n.event_id=$1 and n.user_id=$2 and d.channel='email' and d.delivery_role='primary'`,
          [eventId, userId],
        );
        if (!d || d.status !== "accepted")
          return d?.status ?? "missing_delivery";
        const capture = await findLocalCapture(d);
        if (capture.outcome === "matched")
          found = { delivery: d, captureId: capture.capture_id };
        return capture.outcome;
      },
      { timeout: 15000, interval: 100 },
    )
    .toBe("matched");
  return found!;
}
