import { one, pool, type DB } from "./db.ts";

/** The destination is captured only by the committed verified-identity trigger.
 * Browser-readable notification metadata never carries either email address. */
export async function formerEmailContext(
  db: DB,
  eventId: string,
  userId: string,
  lock = false,
) {
  const receipt = await one(
    db,
    lock
      ? "select * from private.lock_former_email_notice($1,$2)"
      : `select c.former_email,c.expires_at
    from private.email_change_notices c join private.outbox e on e.id=c.event_id
    where c.event_id=$1 and c.user_id=$2 and e.event_type='auth.email_changed'
      and e.resource_type='profile' and e.resource_id=$2
      and c.former_email is not null and c.purged_at is null
      and c.expires_at>clock_timestamp()`,
    [eventId, userId],
  );
  if (!receipt) return null;
  // A row-lock wait may cross the deadline without changing the row. Check
  // database time after acquiring it, before starting an irreversible send.
  if (
    lock &&
    !(
      await one(db, "select $1::timestamptz>clock_timestamp() valid", [
        receipt.expires_at,
      ])
    )?.valid
  )
    return null;
  return {
    email: receipt.former_email,
    title: "Your Pitchside Physio email address changed",
    body: "The sign-in email address for your Pitchside Physio account was changed. Existing sessions were signed out. If you did not make this change, contact support using the link below. This message does not contain a sign-in link or verification code.",
    href: "/support",
    link_label: "Contact support",
  };
}

export async function purgeEmailChangeAddresses() {
  await pool.query("select private.purge_email_change_addresses()");
}
