import { rows, type DB } from "./db.ts";
import type { RecognitionBadge } from "@pitchside/contracts/recognition";

// Call only for the account itself or after the caller authorises full identity.
// Recognition must never become a fingerprint on an anonymous fixture quote.
export async function recognitionBadges(
  db: DB,
  userId: string,
): Promise<RecognitionBadge[]> {
  return rows(
    db,
    `
    select b.name,b.description
    from private.badge_awards a
    join private.marketplace_badges b on b.id=a.badge_id
    join public.profiles p on p.id=a.user_id
    where a.user_id=$1 and a.revoked_at is null and not a.blocked_by_admin
      and b.active and p.account_state='active' and p.verification_status<>'suspended'
      and (b.audience='all' or (b.audience='practitioner' and p.is_practitioner)
        or (b.audience='organiser' and not p.is_practitioner))
    order by a.created_at desc,a.id desc
  `,
    [userId],
  );
}
