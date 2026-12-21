import { one, type DB } from "./db.ts";

export const registrationEvent = "account.practitioner_registered";
export async function registrationContext(
  db: DB,
  event: any,
  recipient: string,
) {
  if (
    event.resource_type !== "profile" ||
    !event.resource_id ||
    !event.recipient_ids.includes(recipient)
  )
    return null;
  const permission = await one(
    db,
    "select private.registration_notice_allowed($1,$2) as allowed",
    [event.resource_id, recipient],
  );
  if (!permission?.allowed) return null;
  const fullAdmin = (
    await one(db, "select is_admin from public.profiles where id=$1", [
      recipient,
    ])
  )?.is_admin;
  return {
    href: fullAdmin
      ? `/admin?tab=directory&account=${event.resource_id}`
      : `/verification?filter=all&account=${event.resource_id}`,
    body: "A new practitioner has verified their email. Review their account and any submitted evidence before granting eligibility. Registration does not establish clinical eligibility.",
  };
}
