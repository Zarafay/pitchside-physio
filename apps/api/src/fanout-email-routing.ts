import { ensure, one, rows, type DB } from "./db.ts";
import type { EmailQueueSource } from "./email-queue-source.ts";
import { FANOUT_RECIPIENT_BATCH_SIZE } from "./fanout-policy.ts";
/** Runs inside the event fanout savepoint. Inbox creation and transport binding
 * become visible together; no Mailpit worker can claim the intermediate row. */
export async function bindFanoutEmailQueue(
  db: DB,
  eventId: string,
  source: EmailQueueSource,
  notificationIds: string[],
) {
  if (source.workClass)
    ensure(
      !!(await one(
        db,
        "select 1 from private.outbox where id=$1 and private.notification_work_class(event_type)=$2",
        [eventId, source.workClass],
      )),
      409,
      "Fanout email work class mismatch",
    );
  ensure(
    notificationIds.length <= FANOUT_RECIPIENT_BATCH_SIZE,
    500,
    "Fanout binding batch exceeded",
  );
  const deliveries = await rows(
    db,
    `select d.* from private.deliveries d
    where d.channel='email' and (d.invitation_event_id=$1 or d.notification_id in(select id from public.notifications where event_id=$1 and id=any($2::uuid[])))
    order by d.id for update`,
    [eventId, notificationIds],
  );
  for (const d of deliveries) {
    if (
      d.email_queue_scope === source.scope &&
      d.email_provider === "ses" &&
      d.email_provider_scope === source.providerScope
    )
      continue;
    ensure(
      d.email_queue_scope === null &&
        d.email_provider === null &&
        d.email_provider_scope === null &&
        d.attempts === 0 &&
        d.smtp_started_at === null &&
        ["queued", "suppressed"].includes(d.status),
      409,
      "Fanout email transport binding conflict",
    );
    await db.query(
      "update private.deliveries set email_provider='ses',email_provider_scope=$2,email_queue_scope=$3 where id=$1",
      [d.id, source.providerScope, source.scope],
    );
  }
}
