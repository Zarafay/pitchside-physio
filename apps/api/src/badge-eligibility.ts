import type { BadgeRule } from "@pitchside/contracts/badge-rules";
// Shared by the worker and the read-only preview. Keep metric definitions identical.
export const badgeAccountMetrics = `p.id,p.full_name,p.is_practitioner,p.account_state,p.verification_status,
 floor(extract(epoch from (now()-p.created_at))/86400) account_days,
 (select count(*) from public.bookings x where x.status='completed' and
 ((p.is_practitioner and x.practitioner_id=p.id) or (not p.is_practitioner and x.requester_id=p.id))) completed_bookings,
 (select count(*) from public.reviews r where r.practitioner_id=p.id and r.status='published') review_count,
 (select avg(rating) from public.reviews r where r.practitioner_id=p.id and r.status='published') average_rating`;
export function badgeEligibility(
  person: any,
  audience: string,
  rules: BadgeRule[],
) {
  const available =
    person.account_state === "active" &&
    person.verification_status !== "suspended";
  const matchesAudience =
    audience === "all" ||
    (audience === "practitioner") === person.is_practitioner;
  const conditions = rules.map((r) => ({
    ...r,
    actual: person[r.metric] == null ? null : Number(person[r.metric]),
    matched: person[r.metric] != null && Number(person[r.metric]) >= r.minimum,
  }));
  return {
    available,
    matches_audience: matchesAudience,
    conditions,
    eligible:
      available && matchesAudience && conditions.every((c) => c.matched),
  };
}
