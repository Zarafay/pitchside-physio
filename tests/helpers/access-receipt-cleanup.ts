import { rows, transaction } from "../../apps/api/src/db.ts";
import { findLocalCapture } from "../../apps/api/src/email-evidence.ts";
import { deleteLocalCaptures } from "./local-captures.ts";

// A seed account can receive a disposable notice without itself being disposable.
// Remove only explicitly identified receipts and their own channel evidence.
export async function cleanupAccessReceiptFixtures(receiptIds: string[]) {
  if (!receiptIds.length) return;
  const captures = new Set<string>();
  await transaction(async (db) => {
    const events = await rows(
      db,
      "select id from private.outbox where event_type='conversation.access_changed' and metadata->>'access_change_id'=any($1::text[]) order by id for update",
      [receiptIds],
    );
    const ids = events.map((e) => e.id);
    await db.query(
      "select id from public.profiles where id in(select user_id from private.conversation_access_changes where id=any($1::uuid[])) order by id for update",
      [receiptIds],
    );
    await db.query(
      "select d.id from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=any($1::uuid[]) order by d.id for update of d",
      [ids],
    );
    await db.query(
      "delete from private.email_provider_health h using private.email_provider_attempts a,private.deliveries d,public.notifications n where h.source_revision=a.observation_revision and a.delivery_id=d.id and d.notification_id=n.id and n.event_id=any($1::uuid[])",
      [ids],
    );
    for (const d of await rows(
      db,
      "select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=any($1::uuid[]) and d.smtp_message_id is not null",
      [ids],
    )) {
      const capture = await findLocalCapture(d);
      if (capture.outcome === "matched") captures.add(capture.capture_id);
    }
    await db.query(
      "delete from private.deliveries where notification_id in(select id from public.notifications where event_id=any($1::uuid[]))",
      [ids],
    );
    await db.query(
      "delete from public.notifications where event_id=any($1::uuid[])",
      [ids],
    );
    await db.query("delete from private.outbox where id=any($1::uuid[])", [
      ids,
    ]);
    await db.query(
      "delete from private.conversation_access_changes where id=any($1::uuid[])",
      [receiptIds],
    );
  });
  await deleteLocalCaptures(captures);
}
