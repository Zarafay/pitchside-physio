import { one, type DB } from "./db.ts";

// The brief names the job poster as completer. Organisation membership never
// grants other managers, finance members or administrators this authority.
// A departed/demoted poster retains the booking record but cannot act for a club.
export async function completionAuthority(
  db: DB,
  b: { requester_id: string; organisation_id?: string | null },
  uid: string,
  lock = false,
) {
  if (uid !== b.requester_id) return false;
  if (!b.organisation_id) return true;
  return !!(await one(
    db,
    `select 1 from public.memberships m join public.profiles p on p.id=m.user_id
     where m.organisation_id=$1 and m.user_id=$2 and m.role in ('owner','manager')
     and p.verification_status<>'suspended'${lock ? " for share of m" : ""}`,
    [b.organisation_id, uid],
  ));
}
