import { one, ensure, type DB } from "./db.ts";
import { audit, emit } from "./events.ts";
import { notifyEligibilityRisk } from "./eligibility-review.ts";
export async function requireCurrentAdministrator(
  db: DB,
  actorId: string,
  sessionId: string | undefined,
) {
  const p = await one(
    db,
    "select is_admin,account_state,verification_status from public.profiles where id=$1 for share",
    [actorId],
  );
  ensure(
    p?.is_admin &&
      p.account_state === "active" &&
      p.verification_status !== "suspended",
    403,
    "Administrator access changed.",
  );
  const session = await one(
    db,
    "select * from private.active_auth_session($1,$2)",
    [sessionId, actorId],
  );
  ensure(
    session?.aal === "aal2" && session.factor_status === "verified",
    403,
    "Current authenticator verification required.",
  );
}
// Caller locks all affected profiles in ID order before changing any account.
export async function changeAccountStatus(
  db: DB,
  person: any,
  actorId: string,
  suspended: boolean,
  reason: string,
) {
  if (!person) return { outcome: "account_missing" };
  if (person.id === actorId) return { outcome: "self_protected" };
  if (person.is_admin) return { outcome: "administrator_protected" };
  if (person.account_state !== "active")
    return { outcome: "account_unavailable" };
  if ((person.verification_status === "suspended") === suspended)
    return { outcome: suspended ? "already_suspended" : "already_active" };
  const p = await one(
    db,
    "update public.profiles set verification_status=$2,account_status_revision=account_status_revision+1 where id=$1 returning account_status_revision",
    [person.id, suspended ? "suspended" : "pending"],
  );
  const receipt = await one(
    db,
    "insert into private.account_status_changes(user_id,actor_id,revision,suspended) values($1,$2,$3,$4) returning id",
    [person.id, actorId, p.account_status_revision, suspended],
  );
  const type = suspended ? "account.suspended" : "account.restored";
  await emit(db, type, "account_status_change", receipt.id, actorId, [
    person.id,
  ]);
  await audit(db, actorId, type, person.id, {
    reason,
    receipt_id: receipt.id,
    revision: p.account_status_revision,
  });
  await notifyEligibilityRisk(db, person.id, actorId);
  return { outcome: suspended ? "suspended" : "restored", id: receipt.id };
}
export const accountStatusEvents = new Set([
  "account.suspended",
  "account.restored",
]);
export async function accountStatusContext(db: DB, event: any, viewer: string) {
  if (!accountStatusEvents.has(event.event_type)) return null;
  const c = await one(
    db,
    "select c.suspended from private.outbox o join private.account_status_changes c on c.id=o.resource_id where o.id=$1 and o.resource_id=$2 and o.event_type=$3 and private.can_read_account_status_notice(o.id,$4)",
    [event.id, event.resource_id, event.event_type, viewer],
  );
  if (!c) return null;
  return c.suspended
    ? {
        href: "/support",
        body: "Your account access has been suspended. Contact support to request a review. Existing bookings and payment records remain subject to their own review; this notice does not cancel them.",
      }
    : {
        href: "/profile",
        body: "Your account access has been restored. Practitioner credentials must still pass their current checks before new work can be accepted. Open your profile to review the next steps.",
      };
}
