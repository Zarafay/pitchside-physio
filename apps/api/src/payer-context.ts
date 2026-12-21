import { one, type DB } from "./db.ts";

export const payerEventTypes = new Set([
  "organisation.payer_requested",
  "organisation.payer_changed",
  "organisation.payer_declined",
  "organisation.payer_cancelled",
  "organisation.payer_expired",
]);
export async function organisationMember(
  db: DB,
  org: string,
  uid: string,
  manager = false,
) {
  return one(
    db,
    `select m.role,p.full_name from public.memberships m join public.profiles p on p.id=m.user_id
    where m.organisation_id=$1 and m.user_id=$2 and p.verification_status<>'suspended'
      and (not $3 or m.role in ('owner','manager'))`,
    [org, uid, manager],
  );
}
export async function payerReady(db: DB, j: any) {
  if (
    await one(
      db,
      "select 1 from private.payer_requests where job_id=$1 and status='pending'",
      [j.id],
    )
  )
    return false;
  if (!j.organisation_id) return j.payer_id === j.owner_id;
  if (!(await organisationMember(db, j.organisation_id, j.payer_id)))
    return false;
  if (j.payer_id === j.owner_id) return true;
  return !!(await one(
    db,
    "select 1 from private.payer_requests where job_id=$1 and proposed_payer_id=$2 and job_version=$3 and status='accepted'",
    [j.id, j.payer_id, j.version],
  ));
}
export async function pendingPayerRequestValid(db: DB, r: any, j: any) {
  return (
    r.status === "pending" &&
    !j.removed_at &&
    j.status === "open" &&
    j.cover_type === "fixture" &&
    j.version === r.job_version &&
    !!(await one(
      db,
      "select 1 where $1::timestamptz>clock_timestamp() and $2::timestamptz>clock_timestamp()",
      [r.expires_at, j.arrival_at],
    )) &&
    !!(await organisationMember(db, j.organisation_id, r.proposer_id, true)) &&
    !!(await organisationMember(db, j.organisation_id, r.proposed_payer_id))
  );
}
// Both fanout and dispatch revalidate the exact request. A delayed acceptance
// prompt cannot survive expiry, a changed fixture, or revoked organisation access.
export async function payerNotificationContext(db: DB, e: any, uid: string) {
  if (!payerEventTypes.has(e.event_type)) return null;
  const r = await one(
    db,
    "select * from private.payer_requests where id=$1 and job_id=$2",
    [e.metadata?.request_id, e.resource_id],
  );
  if (!r) return null;
  const j = await one(db, "select * from public.jobs where id=$1", [r.job_id]);
  if (!j?.organisation_id) return null;
  const member = await organisationMember(db, j.organisation_id, uid);
  if (
    !member ||
    !(uid === r.proposed_payer_id || ["owner", "manager"].includes(member.role))
  )
    return null;
  const expected: Record<string, string[]> = {
    "organisation.payer_requested": ["pending"],
    "organisation.payer_changed": ["accepted"],
    "organisation.payer_declined": ["declined"],
    "organisation.payer_cancelled": ["cancelled", "superseded"],
    "organisation.payer_expired": ["expired"],
  };
  if (!expected[e.event_type]?.includes(r.status)) return null;
  if (r.status === "pending" && !(await pendingPayerRequestValid(db, r, j)))
    return null;
  if (
    r.status === "accepted" &&
    (j.payer_id !== r.proposed_payer_id || j.version !== r.job_version)
  )
    return null;
  const when = new Intl.DateTimeFormat("en-IE", {
    timeZone: "Europe/Dublin",
    dateStyle: "medium",
    timeStyle: "short",
  });
  const action =
    r.status === "pending"
      ? "Review the fixture and accept or decline payment responsibility. Acceptance does not charge you; a selected quote must still be reviewed and paid separately."
      : r.status === "accepted"
        ? "Payment responsibility was accepted for this fixture version. No payment was taken. The assigned payer must separately review and pay any selected quote."
        : "This payment responsibility request is no longer awaiting acceptance. The current payer assignment has not been changed by this closure.";
  return {
    body: `${j.title}\nFixture: ${when.format(new Date(j.starts_at))}\nVenue: ${j.venue}, ${j.county}\nAll times Europe/Dublin.\n\n${action}`,
    href: uid === r.proposed_payer_id ? "/payment-requests" : `/jobs/${j.id}`,
  };
}
