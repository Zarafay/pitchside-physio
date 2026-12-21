import { rows, type DB } from "./db.ts";
import type { User } from "./auth.ts";

// Caller must authorize booking access first. Auth middleware only grants
// is_admin after verifying the current MFA session; check both here as well.
export async function bookingCases(db: DB, bookingId: string, viewer: User) {
  return rows(
    db,
    `select id,booking_id,category,status,resolution,created_at,review_version,
      coalesce(reporter_id=$2 or $3,false) description_visible,
      case when reporter_id=$2 or $3 then description else null end description,
      case when reporter_id=$2 or $3 then reporter_id else null end reporter_id
     from public.cases where booking_id=$1 order by created_at,id`,
    [
      bookingId,
      viewer.id,
      viewer.is_admin === true && viewer.mfa_verified === true,
    ],
  );
}
