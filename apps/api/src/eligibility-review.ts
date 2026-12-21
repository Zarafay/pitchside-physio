import {
  currentRequiredEvidence,
  recordCredentialTransition,
} from "./credential-eligibility.ts";
import { provisionalPolicy as policy } from "@pitchside/contracts/policies";
import { one, type DB } from "./db.ts";
import type { User } from "./auth.ts";

// Re-evaluate the whole evidence set: an expired/rejected old document must
// not invalidate an approved replacement of the same kind.
export async function refreshVerification(
  db: DB,
  userId: string,
  actorId: string | null = null,
) {
  const profile = await one<User>(
    db,
    "select * from public.profiles where id=$1 for update",
    [userId],
  );
  if (!profile || profile.account_state !== "active") return;
  const kinds = await currentRequiredEvidence(db, userId);
  await recordCredentialTransition(db, profile, kinds, actorId);
  if (profile.verification_status === "suspended") return;
  const verified = policy.requiredCredentialKinds.every((kind) =>
    kinds.includes(kind),
  );
  await db.query(
    "update public.profiles set verification_status=$2 where id=$1",
    [userId, verified ? "verified" : "needs_information"],
  );
}

export { reviewPractitionerBookings as notifyEligibilityRisk } from "./booking-eligibility.ts";
