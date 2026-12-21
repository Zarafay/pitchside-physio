import { one, type DB } from "./db.ts";
export const studentEvents = new Set([
  "student_profile.submitted",
  "student_profile.reviewed",
  "student_profile.more_information",
]);
export async function studentNoticeContext(db: DB, event: any, viewer: string) {
  if (
    !studentEvents.has(event.event_type) ||
    event.resource_type !== "student_profile_change"
  )
    return null;
  const h = await one(
    db,
    `select h.user_id,h.revision,h.action,s.revision current_revision,p.is_admin from private.student_profile_history h join private.student_profiles s on s.user_id=h.user_id join public.profiles p on p.id=$2 where h.id=$1 and private.can_read_student_notice($3,$2)`,
    [event.resource_id, viewer, event.id],
  );
  if (!h || h.revision !== h.current_revision) return null;
  const own = h.user_id === viewer;
  return {
    href: own
      ? "/profile?section=credentials"
      : `${h.is_admin ? "/admin?tab=credentials&" : "/verification?"}view=students&account=${h.user_id}`,
    body:
      h.action === "submitted"
        ? own
          ? "Your student information is awaiting review."
          : "A student has submitted information for verification review."
        : h.action === "more_information"
          ? "The verification team needs more information. Open your private student profile to read their request."
          : "Your student information has been reviewed. This does not approve independent pitchside work. Check your documents and role eligibility separately.",
  };
}
