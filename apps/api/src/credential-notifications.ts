import { informationProjection } from "./credential-information.ts";
import { one, rows, type DB } from "./db.ts";
import { clearedCredentialSQL } from "./document-quarantine.ts";
import { provisionalPolicy as policy } from "@pitchside/contracts/policies";
import { emit, admins } from "./events.ts";
import {
  refreshVerification,
  notifyEligibilityRisk,
} from "./eligibility-review.ts";

export const scheduledCredentialTypes = new Set([
  "credential.expiry_reminder",
  "credential.expired",
]);
export async function credentialAudience(
  db: DB,
  event: any,
  recipient: string,
) {
  if (
    !(
      await one(
        db,
        "select private.can_read_verification_notice($1,$2) allowed",
        [event.id, recipient],
      )
    )?.allowed
  )
    return null;

  const c = await one(
    db,
    "select user_id from public.credentials where id=$1",
    [event.resource_id],
  );
  if (!c) return null;
  if (recipient === c.user_id) return { href: "/profile?section=credentials" };
  return (await one(
    db,
    "select 1 from public.profiles where id=$1 and private.has_staff_permission(id,'verification')",
    [recipient],
  ))
    ? { href: "/verification?filter=all" }
    : null;
}
export const credentialDaysSQL =
  "(c.expires_at-(now() at time zone 'Europe/Dublin')::date)";
export function replacementSQL() {
  return `exists(select 1 from public.credentials r where r.user_id=c.user_id and r.kind=c.kind and r.id<>c.id
    and r.status='approved' and ${clearedCredentialSQL("r")}
    and (r.expires_at is null or r.expires_at>=(now() at time zone 'Europe/Dublin')::date)
    and (r.expires_at is null or r.expires_at>c.expires_at or (r.expires_at=c.expires_at and (r.created_at,r.id)>(c.created_at,c.id))))`;
}
export function credentialProjection() {
  return `select c.*,${informationProjection},p.full_name,p.profession,${credentialDaysSQL} as days_remaining,
    ${replacementSQL()} as has_replacement,${clearedCredentialSQL("c")} as scan_cleared,
    case when c.storage_path is null then 'not_required' else coalesce(ds.status,'queued') end as scan_status,ds.error_code as scan_error,ds.mime as document_mime
    from public.credentials c join public.profiles p on p.id=c.user_id
    left join private.document_scans ds on ds.credential_id=c.id and ds.storage_path=c.storage_path`;
}
export function credentialPhase(c: any) {
  if (
    !c.expires_at ||
    c.days_remaining === null ||
    c.has_replacement ||
    !c.scan_cleared
  )
    return null;
  if (c.days_remaining < 0)
    return ["approved", "expired"].includes(c.status)
      ? { type: "credential.expired", days: null }
      : null;
  if (c.status !== "approved") return null;
  const days = [...policy.credentialReminderDays]
    .sort((a, b) => a - b)
    .find((d) => c.days_remaining <= d);
  return days === undefined
    ? null
    : { type: "credential.expiry_reminder", days };
}
export async function scheduleCredentials(db: DB, credentialId?: string) {
  const phaseSQL = `(select min(d) from unnest($1::int[]) as windows(d) where ${credentialDaysSQL}<=d)`;
  const keySQL = `('credential.expiry_reminder:'||c.id::text||':'||c.expires_at::text||':'||${phaseSQL}::text||'d')`;
  // Filter already-receipted reminders before LIMIT: one full page of old
  // reminders cannot starve later records. Expiration transitions always run.
  const credentials = await rows(
    db,
    `${credentialProjection()}
    where c.status='approved' and c.expires_at is not null
      and ${credentialDaysSQL}<= (select max(d) from unnest($1::int[]) as windows(d))
      and ($2::uuid is null or c.id=$2)
      and (${credentialDaysSQL}<0 or (${clearedCredentialSQL("c")} and not ${replacementSQL()}
        and not exists(select 1 from private.schedule_receipts s where s.key=${keySQL}
          or (${phaseSQL}=30 and s.key='credential.expiry_reminder:'||c.id::text||':'||c.expires_at::text))))
    order by c.expires_at,c.id for update of c skip locked limit 100`,
    [policy.credentialReminderDays, credentialId || null],
  );
  for (const c of credentials) {
    const phase = credentialPhase(c);
    if (c.days_remaining < 0) {
      await db.query(
        "update public.credentials set status='expired' where id=$1",
        [c.id],
      );
      await refreshVerification(db, c.user_id);
      if (phase) await notifyEligibilityRisk(db, c.user_id, null);
    }
    if (!phase) continue;
    const key = `${phase.type}:${c.id}:${c.expires_at}${phase.days ? `:${phase.days}d` : ""}`;
    if (
      !(await one(
        db,
        "insert into private.schedule_receipts(key) values($1) on conflict do nothing returning key",
        [key],
      ))
    )
      continue;
    await emit(
      db,
      phase.type,
      "credential",
      c.id,
      null,
      [c.user_id, ...(await admins(db, "verification"))],
      {
        expires_on: c.expires_at,
        ...(phase.days ? { reminder_days: phase.days } : {}),
      },
    );
  }
}
export async function scheduledCredentialContext(
  db: DB,
  event: any,
  recipient: string,
) {
  if (
    !(
      await one(
        db,
        "select private.can_read_verification_notice($1,$2) allowed",
        [event.id, recipient],
      )
    )?.allowed
  )
    return null;

  if (!scheduledCredentialTypes.has(event.event_type)) return null;
  const c = await one(db, `${credentialProjection()} where c.id=$1`, [
    event.resource_id,
  ]);
  if (!c || c.expires_at !== event.metadata?.expires_on) return null;
  const phase = credentialPhase(c);
  if (
    !phase ||
    phase.type !== event.event_type ||
    (phase.days && phase.days !== event.metadata?.reminder_days)
  )
    return null;
  const owner = recipient === c.user_id;
  if (
    !owner &&
    !(await one(
      db,
      "select 1 from public.profiles where id=$1 and private.has_staff_permission(id,'verification')",
      [recipient],
    ))
  )
    return null;
  const when =
    c.days_remaining < 0
      ? "has expired"
      : c.days_remaining === 0
        ? "expires today"
        : `expires in ${c.days_remaining} days`;
  return {
    body: `${owner ? "Your" : `${c.full_name}'s`} ${c.kind.replaceAll("_", " ")} ${when}.\nDocument: ${c.label}\nValid through: ${c.expires_at} (Europe/Dublin).\n\n${owner ? "Submit replacement evidence from your profile. Approval is required before it counts towards eligibility." : "Review this practitioner's evidence and any affected bookings. A pending upload does not restore eligibility."}`,
    href: owner
      ? "/profile?section=credentials"
      : `/verification?filter=${phase.days ? "expiring" : "expired"}`,
  };
}
