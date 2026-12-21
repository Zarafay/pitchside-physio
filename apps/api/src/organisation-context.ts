import { rows, ensure, type DB } from "./db.ts";
import { lockOrganisation } from "./organisation-lock.ts";

// Operational bound for the local membership selector, not a commercial plan.
export const organisationLimit = 20;
export async function lockMembershipAccount(db: DB, uid: string) {
  await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
    `membership-user:${uid}`,
  ]);
}
export async function organisationContexts(db: DB, uid: string) {
  return rows(
    db,
    `select o.id,o.name,o.county,m.role,m.role in ('owner','manager') as can_post
    from public.organisations o join public.memberships m on m.organisation_id=o.id
    where m.user_id=$1 order by o.name,o.id`,
    [uid],
  );
}
export async function ensureMembershipRoom(db: DB, uid: string) {
  await lockMembershipAccount(db, uid);
  const current = await rows(
    db,
    "select organisation_id from public.memberships where user_id=$1",
    [uid],
  );
  ensure(
    current.length < organisationLimit,
    409,
    `This account has reached the ${organisationLimit}-organisation limit. Contact support before joining another team.`,
  );
}
export async function postingOrganisation(
  db: DB,
  uid: string,
  requested: string | null | undefined,
) {
  if (requested === null) return null; // An explicit personal request.
  if (requested !== undefined) {
    await lockOrganisation(db, requested);
    const membership = await rows(
      db,
      "select role from public.memberships where organisation_id=$1 and user_id=$2",
      [requested, uid],
    );
    ensure(
      membership.some((m) => ["owner", "manager"].includes(m.role)),
      403,
      "Current owner or manager access is required to post for this organisation.",
    );
    return requested;
  }
  // Compatibility with older single-organisation clients only. Never choose
  // an arbitrary first team for a multi-membership account.
  const before = await rows(
    db,
    "select organisation_id,role from public.memberships where user_id=$1 order by organisation_id",
    [uid],
  );
  ensure(
    before.length <= 1,
    409,
    "Choose who you are posting for: yourself or a specific organisation.",
  );
  const selected =
    before.find((m) => ["owner", "manager"].includes(m.role))
      ?.organisation_id ?? null;
  await lockOrganisation(db, selected); // Organisation before account lock.
  await lockMembershipAccount(db, uid);
  const after = await rows(
    db,
    "select organisation_id,role from public.memberships where user_id=$1 order by organisation_id",
    [uid],
  );
  ensure(
    JSON.stringify(before) === JSON.stringify(after),
    409,
    "Your teams changed. Refresh and choose who you are posting for.",
  );
  return selected;
}
