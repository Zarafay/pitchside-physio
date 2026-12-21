import { rows, transaction } from "../../apps/api/src/db.ts";
import { findLocalCapture } from "../../apps/api/src/email-evidence.ts";
import { deleteLocalCaptures } from "./local-captures.ts";
export async function cleanupStaffInvitations(ids: string[]) {
  const captures = new Set<string>();
  await transaction(async (db) => {
    const events = await rows(
      db,
      "select o.id from private.outbox o join private.staff_invitation_history h on h.id=o.resource_id where h.invitation_id=any($1::uuid[]) order by o.id for update of o",
      [ids],
    );
    const eids = events.map((e) => e.id);
    const deliveries = await rows(
      db,
      "select d.* from private.deliveries d left join public.notifications n on n.id=d.notification_id where coalesce(n.event_id,d.invitation_event_id)=any($1::uuid[]) order by d.id for update of d",
      [eids],
    );
    for (const d of deliveries) {
      if (d.smtp_message_id) {
        const c = await findLocalCapture(d);
        if (c.outcome === "matched") captures.add(c.capture_id);
      }
    }
    await db.query(
      "delete from private.email_provider_health h using private.email_provider_attempts a where h.source_revision=a.observation_revision and a.delivery_id=any($1::uuid[])",
      [deliveries.map((d) => d.id)],
    );
    await db.query("delete from private.deliveries where id=any($1::uuid[])", [
      deliveries.map((d) => d.id),
    ]);
    await db.query(
      "delete from public.notifications where event_id=any($1::uuid[])",
      [eids],
    );
    await db.query("delete from private.outbox where id=any($1::uuid[])", [
      eids,
    ]);
    await db.query(
      "delete from private.staff_invitation_history where invitation_id=any($1::uuid[])",
      [ids],
    );
    await db.query(
      "delete from private.staff_invitations where id=any($1::uuid[])",
      [ids],
    );
    await db.query(
      "delete from private.audit where resource_id=any($1::uuid[])",
      [ids],
    );
  });
  await deleteLocalCaptures(captures);
}
