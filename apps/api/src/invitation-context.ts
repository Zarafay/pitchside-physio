import { one, type DB } from "./db.ts";
import {
  staffInvitationEventTypes,
  staffInvitationContext,
} from "./staff-invitation-notifications.ts";
export const invitationEventTypes = new Set([
  ...staffInvitationEventTypes,
  "organisation.invited",
  "organisation.invite_resent",
  "organisation.invite_accepted",
  "organisation.invite_declined",
  "organisation.invite_revoked",
  "organisation.invite_expired",
]);
export async function activeInviter(db: DB, i: any) {
  return !!(await one(
    db,
    `select 1 from public.memberships m join public.profiles p on p.id=m.user_id where m.organisation_id=$1 and m.user_id=$2 and m.role='owner' and p.verification_status<>'suspended'`,
    [i.organisation_id, i.inviter_id],
  ));
}
export async function validInvitation(db: DB, i: any) {
  return (
    i.status === "pending" &&
    !!(await one(db, "select 1 where $1::timestamptz>clock_timestamp()", [
      i.expires_at,
    ])) &&
    (await activeInviter(db, i))
  );
}
export async function invitationContext(
  db: DB,
  e: any,
  uid?: string,
): Promise<any> {
  if (staffInvitationEventTypes.has(e.event_type))
    return staffInvitationContext(db, e, uid);
  if (!invitationEventTypes.has(e.event_type) || !e.metadata?.invitation_id)
    return null;
  const i = await one(
    db,
    `select i.*,o.name from public.organisation_invites i join public.organisations o on o.id=i.organisation_id where i.id=$1 and i.organisation_id=$2`,
    [e.metadata.invitation_id, e.resource_id],
  );
  if (!i || i.generation !== e.metadata.generation) return null;
  const expected: Record<string, string> = {
    "organisation.invited": "pending",
    "organisation.invite_resent": "pending",
    "organisation.invite_accepted": "accepted",
    "organisation.invite_declined": "declined",
    "organisation.invite_revoked": "revoked",
    "organisation.invite_expired": "expired",
  };
  if (
    i.status !== expected[e.event_type] ||
    (i.status === "pending" && !(await validInvitation(db, i)))
  )
    return null;
  const target = await one(
    db,
    "select id,email,verification_status from public.profiles where lower(email)=$1",
    [i.invitee_email],
  );
  // An invitation bound to an existing account must never migrate to a reused address.
  if (i.invitee_id && (!target || target.id !== i.invitee_id)) return null;
  if (target?.verification_status === "suspended") return null;
  if (
    uid &&
    uid !== target?.id &&
    !(await one(
      db,
      `select 1 from public.memberships where organisation_id=$1 and user_id=$2 and role='owner'`,
      [i.organisation_id, uid],
    ))
  )
    return null;
  const when = new Date(i.expires_at).toLocaleString("en-IE", {
    timeZone: "Europe/Dublin",
    dateStyle: "medium",
    timeStyle: "short",
  });
  const pending = i.status === "pending";
  return {
    email: i.invitee_email,
    target_id: target?.id,
    invitation_id: i.id,
    href: "/organisation",
    body: pending
      ? uid && uid !== target?.id
        ? `A ${i.role} invitation to ${i.name} is awaiting the recipient’s acceptance. It expires ${when} (Ireland). No membership is granted before acceptance.`
        : `${i.name} has invited you to join as ${i.role}. Sign in with the invited email address, or create and verify an account using that address. Review and accept in Club & team before any access is granted.\nExpires ${when} (Ireland).\nIf this invitation was unexpected, you can ignore it.`
      : `The invitation to ${i.name} as ${i.role} is ${i.status}. Open Club & team to review your current access.`,
  };
}
