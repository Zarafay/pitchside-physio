import { one, pool, type DB } from "./db.ts";
export const staffInvitationEventTypes = new Set(
  ["created", "resent", "accepted", "declined", "revoked", "expired"].map(
    (x) => "staff.invitation_" + x,
  ),
);
export async function staffInvitationContext(
  db: DB,
  event: any,
  userId?: string,
) {
  if (!staffInvitationEventTypes.has(event.event_type)) return null;
  const row = await one(
    db,
    "select private.staff_invitation_notice_context($1,$2) context",
    [event.id, userId ?? null],
  );
  const context = row?.context;
  if (!context) return null;
  const when = new Date(context.expires_at).toLocaleString("en-IE", {
    timeZone: "Europe/Dublin",
    dateStyle: "medium",
    timeStyle: "short",
  });
  return {
    ...context,
    body:
      context.status === "pending"
        ? context.is_manager
          ? `A staff invitation is awaiting acceptance. It expires ${when} (Ireland). Review its current status in Staff invitations.`
          : `You have been invited to a Pitchside Physio staff department. Sign in or create and verify an account with this email address, then review the permissions in Staff invitations. Access begins only after acceptance and requires authenticator verification. Expires ${when} (Ireland). If unexpected, you can decline or ignore it.`
        : `A staff invitation is ${context.status}. Open Staff invitations to review its current status. No invitation grants full administrator access.`,
  };
}
export async function maintainStaffInvitations() {
  return (
    await one(pool, "select private.maintain_staff_invitations() checked")
  ).checked;
}
