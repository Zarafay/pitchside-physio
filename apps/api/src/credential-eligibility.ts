import { one, rows, type DB } from "./db.ts";
import { clearedCredentialSQL } from "./document-quarantine.ts";
import { provisionalPolicy as policy } from "@pitchside/contracts/policies";
import { emit, audit } from "./events.ts";

export const credentialTransitionEvents = new Set([
  "eligibility.restricted",
  "credential.restored",
]);
export async function currentRequiredEvidence(
  db: DB,
  userId: string,
): Promise<string[]> {
  const evidence = await rows(
    db,
    `select distinct kind from public.credentials c where user_id=$1 and kind=any($2::text[]) and status='approved' and ${clearedCredentialSQL("c")} and (expires_at is null or expires_at>=(clock_timestamp() at time zone 'Europe/Dublin')::date) order by kind`,
    [userId, policy.requiredCredentialKinds],
  );
  return evidence.map((c) => c.kind);
}
// Caller holds the profile row lock within the credential-change transaction.
export async function recordCredentialTransition(
  db: DB,
  profile: any,
  valid: string[],
  actorId: string | null,
) {
  if (!profile.is_practitioner || profile.account_state !== "active") return;
  const previous = await one(
    db,
    "select * from private.credential_eligibility_state where user_id=$1",
    [profile.id],
  );
  if (!previous) {
    await db.query(
      "insert into private.credential_eligibility_state(user_id,valid_kinds,ever_valid_kinds,policy_version) values($1,$2,$2,$3)",
      [profile.id, valid, policy.credentialEligibilityVersion],
    );
    return;
  }
  if (
    previous.policy_version === policy.credentialEligibilityVersion &&
    JSON.stringify(previous.valid_kinds) === JSON.stringify(valid)
  )
    return;
  const ever = [
    ...new Set<string>([...previous.ever_valid_kinds, ...valid]),
  ].sort();
  const next = await one(
    db,
    "update private.credential_eligibility_state set valid_kinds=$2,ever_valid_kinds=$3,revision=revision+1,policy_version=$4,changed_at=clock_timestamp() where user_id=$1 returning revision",
    [profile.id, valid, ever, policy.credentialEligibilityVersion],
  );
  // A policy change establishes a new baseline. It is not a credential decision.
  if (previous.policy_version !== policy.credentialEligibilityVersion) return;
  const lost = previous.valid_kinds.filter(
    (kind: string) => !valid.includes(kind),
  );
  const restored = valid.filter(
    (kind) =>
      !previous.valid_kinds.includes(kind) &&
      previous.ever_valid_kinds.includes(kind),
  );
  const metadata = (kinds: string[]) => ({
    revision: next.revision,
    policy_version: policy.credentialEligibilityVersion,
    changed_kinds: kinds,
  });
  if (lost.length) {
    await emit(
      db,
      "eligibility.restricted",
      "credential_eligibility",
      profile.id,
      actorId,
      [profile.id],
      metadata(lost),
    );
    await audit(
      db,
      actorId,
      "eligibility.restricted",
      profile.id,
      metadata(lost),
    );
  }
  if (restored.length) {
    await emit(
      db,
      "credential.restored",
      "credential_eligibility",
      profile.id,
      actorId,
      [profile.id],
      metadata(restored),
    );
    await audit(
      db,
      actorId,
      "credential.restored",
      profile.id,
      metadata(restored),
    );
  }
}
export async function credentialTransitionContext(
  db: DB,
  event: any,
  recipient: string,
) {
  if (
    !credentialTransitionEvents.has(event.event_type) ||
    event.resource_type !== "credential_eligibility" ||
    event.resource_id !== recipient ||
    !event.recipient_ids.includes(recipient) ||
    !Number.isInteger(event.metadata?.revision) ||
    event.metadata?.policy_version !== policy.credentialEligibilityVersion
  )
    return null;
  const state = await one(
    db,
    `select s.*,p.account_state,p.verification_status,p.is_practitioner from private.credential_eligibility_state s join public.profiles p on p.id=s.user_id where s.user_id=$1`,
    [recipient],
  );
  if (
    !state ||
    state.account_state !== "active" ||
    state.verification_status === "suspended" ||
    !state.is_practitioner ||
    state.revision !== event.metadata.revision ||
    state.policy_version !== policy.credentialEligibilityVersion
  )
    return null;
  const kinds = event.metadata.changed_kinds;
  if (
    !Array.isArray(kinds) ||
    !kinds.length ||
    !kinds.every((k) =>
      (policy.requiredCredentialKinds as readonly string[]).includes(k),
    )
  )
    return null;
  const valid = await currentRequiredEvidence(db, recipient);
  if (JSON.stringify(valid) !== JSON.stringify(state.valid_kinds)) return null;
  const restored = event.event_type === "credential.restored";
  if (!kinds.every((k) => (restored ? valid.includes(k) : !valid.includes(k))))
    return null;
  return {
    href: "/profile?section=credentials",
    body: restored
      ? "Previously unavailable required credential evidence is current again. Open your private profile to check any remaining requirements. Each opportunity still has its own date, role and availability checks."
      : "Some required credential evidence is no longer current. Open your private profile to review the affected checks and submit replacement evidence. Existing bookings may need review.",
  };
}
export async function credentialEligibilityView(db: DB, profile: any) {
  if (!profile.is_practitioner) return null;
  const valid = await currentRequiredEvidence(db, profile.id);
  const checks = policy.requiredCredentialKinds.map((kind) => ({
    kind,
    label: kind === "qualification" ? "Qualification" : "Insurance",
    current: valid.includes(kind),
  }));
  const student = profile.profession.toLowerCase().includes("student");
  const allCurrent = checks.every((c) => c.current);
  return {
    policy_version: policy.credentialEligibilityVersion,
    checks,
    independent_role_checks_pass:
      profile.account_state === "active" &&
      profile.verification_status === "verified" &&
      !student &&
      allCurrent,
    summary: student
      ? "Independent bookings are unavailable for student profiles."
      : !allCurrent
        ? "Required evidence needs attention. Upload replacement documents for review."
        : profile.verification_status !== "verified"
          ? "Your required evidence is current. Account verification review is still required."
          : "Your required evidence is current.",
    detail:
      "Each opportunity also checks your profession, availability and document validity through the end of the booking.",
  };
}
