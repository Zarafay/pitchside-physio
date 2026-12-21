import { one, type DB } from "./db.ts";
export const badgeEvents = new Set(["badge.awarded", "badge.revoked"]);
export async function badgeNoticeContext(db: DB, event: any, userId: string) {
  if (event.resource_type !== "badge_award") return null;
  const a = await one(
    db,
    `select a.*,b.name,b.active,p.account_state from private.badge_awards a
    join private.marketplace_badges b on b.id=a.badge_id join public.profiles p on p.id=a.user_id
    where a.id=$1 and a.user_id=$2`,
    [event.resource_id, userId],
  );
  if (!a || a.account_state !== "active" || !a.active) return null;
  const revoked = event.event_type === "badge.revoked";
  if (revoked !== Boolean(a.revoked_at)) return null;
  if (
    revoked &&
    (await one(
      db,
      "select id from private.badge_awards where badge_id=$1 and user_id=$2 and revoked_at is null",
      [a.badge_id, userId],
    ))
  )
    return null;
  return {
    href: "/profile",
    body: revoked
      ? `Your ${a.name} recognition badge is no longer active. View your profile for current badges.`
      : `You have received the ${a.name} recognition badge. View it on your profile.`,
  };
}
