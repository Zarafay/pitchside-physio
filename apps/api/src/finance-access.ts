import {
  departmentSession,
  liveWorkspaceSession,
} from "./workspace-session.ts";
import { ensure, one, type DB } from "./db.ts";
import type { User } from "./auth.ts";
export const financeQueues = new Set([
  "payments",
  "payouts",
  "provider_events",
  "connect_accounts",
  "transfers",
  "bank_payouts",
  "bank_payout_scans",
]);
// Mutation callers acquire the domain lock first. This profile lock serializes
// the final authority check with department revocation and account suspension.
export async function financeAuthority(
  db: DB,
  actor: string,
  sessionId?: string,
  lock = true,
) {
  if (lock)
    await db.query("select id from public.profiles where id=$1 for share", [
      actor,
    ]);
  ensure(
    (
      await one(
        db,
        "select private.has_staff_permission($1,'finance') allowed",
        [actor],
      )
    )?.allowed,
    403,
    "Current finance workspace access required.",
  );
  if (sessionId) {
    ensure(
      await liveWorkspaceSession(db, sessionId, actor),
      403,
      "Finance session changed.",
    );
  }
}
export async function currentFinance(db: DB, u: User, lock = false) {
  ensure(departmentSession(u, "finance"), 403, "Finance access required.");
  await financeAuthority(db, u.id, u.auth_session_id, lock);
}
