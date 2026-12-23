import { liveWorkspaceSession } from "./workspace-session.ts";
import { ensure, one, type DB } from "./db.ts";

// Credential lock is acquired first by the caller. The profile lock serializes
// this decision with staff revocation, suspension and account closure.
export async function verificationActor(
  db: DB,
  actor: string,
  owner: string,
  sessionId?: string,
) {
  ensure(
    actor !== owner,
    403,
    "Another verifier must review your own evidence.",
  );
  await db.query("select id from public.profiles where id=$1 for share", [
    actor,
  ]);
  ensure(
    (
      await one(
        db,
        "select private.has_staff_permission($1,'verification') allowed",
        [actor],
      )
    )?.allowed,
    403,
    "Verification workspace permission required.",
  );
  if (sessionId) {
    ensure(
      await liveWorkspaceSession(db, sessionId, actor),
      403,
      "Staff verification required.",
    );
  }
}
