import { one, type DB } from "./db.ts";
export const ownershipEvents = new Set([
  "organisation.ownership_requested",
  "organisation.ownership_accepted",
  "organisation.ownership_declined",
  "organisation.ownership_revoked",
  "organisation.ownership_expired",
]);
export async function validOwnership(db: DB, r: any) {
  return (
    r.status === "pending" &&
    !!(await one(
      db,
      `select 1 where $1::timestamptz>clock_timestamp()
  and (select count(*) from public.memberships where organisation_id=$2 and role='owner')=1
  and exists(select 1 from public.memberships m join public.profiles p on p.id=m.user_id where m.organisation_id=$2 and m.user_id=$3 and m.role='owner' and m.revision=$5 and p.verification_status<>'suspended')
  and exists(select 1 from public.memberships m join public.profiles p on p.id=m.user_id where m.organisation_id=$2 and m.user_id=$4 and m.role in ('manager','finance') and m.revision=$6 and p.verification_status<>'suspended')`,
      [
        r.expires_at,
        r.organisation_id,
        r.proposer_id,
        r.target_id,
        r.proposer_revision,
        r.target_revision,
      ],
    ))
  );
}
export async function ownershipContext(db: DB, e: any, uid: string) {
  if (!ownershipEvents.has(e.event_type) || !e.metadata?.ownership_request_id)
    return null;
  const r = await one(
    db,
    "select * from private.ownership_requests where id=$1 and organisation_id=$2",
    [e.metadata.ownership_request_id, e.resource_id],
  );
  if (!r || ![r.proposer_id, r.target_id].includes(uid)) return null;
  const expected =
    e.event_type.split("_").at(-1) === "requested"
      ? "pending"
      : e.event_type.split("_").at(-1);
  if (
    r.status !== expected ||
    (r.status === "pending" && !(await validOwnership(db, r)))
  )
    return null;
  if (
    !(await one(
      db,
      "select 1 from public.profiles where id=$1 and verification_status<>'suspended'",
      [uid],
    ))
  )
    return null;
  // Minimal security receipt remains available to the two parties after later
  // membership changes. It never includes team names, member emails or secrets.
  return {
    href: "/organisation",
    body:
      r.status === "pending"
        ? "A club ownership handover awaits review in Club & team. It expires " +
          new Date(r.expires_at).toLocaleString("en-IE", {
            timeZone: "Europe/Dublin",
          }) +
          " (Ireland). Both parties must confirm their password. The outgoing owner remains a manager. Existing payment and completion responsibilities do not transfer."
        : `A club ownership handover is ${r.status}. Review your current access in Club & team. Existing payment and completion responsibilities have not been transferred.`,
  };
}
