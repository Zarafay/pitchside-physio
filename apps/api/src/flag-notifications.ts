import { one, rows, type DB } from "./db.ts";
import { emit } from "./events.ts";
export const flagEvents = new Set([
  "moderation.flag_assigned",
  "moderation.flag_unassigned",
  "moderation.flag_review_updated",
  "moderation.flag_resolved",
  "moderation.flag_overdue",
]);
export async function recordFlagNotice(
  db: DB,
  flag: any,
  eventType: string,
  actorId: string | null,
  recipients: (string | null)[],
  previousAssignee: string | null = null,
) {
  if (!flagEvents.has(eventType)) throw new Error("Unknown moderation notice");
  const eligible = await rows(
    db,
    "select id from public.profiles where id=any($1::uuid[]) and is_admin and account_state='active' and verification_status<>'suspended' order by id",
    [[...new Set(recipients.filter(Boolean))]],
  );
  const ids = eligible.map((p) => p.id);
  if (!ids.length) return false;
  const notice = await one(
    db,
    "insert into private.moderation_flag_notices(flag_id,flag_version,event_type,actor_id,recipient_ids,previous_assigned_to) values($1,$2,$3,$4,$5,$6) on conflict(flag_id,flag_version,event_type) do nothing returning id",
    [flag.id, flag.version, eventType, actorId, ids, previousAssignee],
  );
  if (!notice) return false;
  await emit(db, eventType, "moderation_flag_notice", notice.id, actorId, ids);
  return true;
}
export async function scheduleFlagReminders(db: DB) {
  const flags = await rows(
    db,
    `select f.* from private.moderation_flags f join public.profiles p on p.id=f.assigned_to
    where f.state='open' and f.due_on<(now() at time zone 'Europe/Dublin')::date and f.overdue_notice_version is distinct from f.version
    and p.is_admin and p.account_state='active' and p.verification_status<>'suspended'
    order by f.due_on,f.id limit 50 for update of f skip locked`,
  );
  for (const f of flags) {
    await recordFlagNotice(db, f, "moderation.flag_overdue", null, [
      f.assigned_to,
    ]);
    await db.query(
      "update private.moderation_flags set overdue_notice_version=version where id=$1",
      [f.id],
    );
  }
  return { checked: flags.length };
}
export async function flagNoticeContext(db: DB, event: any, userId: string) {
  if (
    !flagEvents.has(event.event_type) ||
    event.resource_type !== "moderation_flag_notice"
  )
    return null;
  const row = await one(
    db,
    `select n.flag_id,n.event_type from private.outbox o join private.moderation_flag_notices n on n.id=o.resource_id
    where o.id=$1 and o.resource_id=$2 and o.event_type=$3 and private.can_read_flag_notice(o.id,$4)`,
    [event.id, event.resource_id, event.event_type, userId],
  );
  if (!row) return null;
  const bodies: Record<string, string> = {
    "moderation.flag_assigned":
      "A private moderation flag has been assigned to you. Open the admin workspace to review it.",
    "moderation.flag_unassigned":
      "A moderation flag is no longer assigned to you. Open the admin workspace for its current review plan.",
    "moderation.flag_review_updated":
      "The review plan for your assigned moderation flag has changed. Check the current deadline and priority in the admin workspace.",
    "moderation.flag_resolved":
      "A moderation flag you created or were assigned has been resolved. The recorded decision is available in the admin workspace.",
    "moderation.flag_overdue":
      "Your assigned moderation flag is past its review deadline. Review it or update its plan in the admin workspace.",
  };
  return {
    href: `/admin?tab=flags&flag=${row.flag_id}`,
    body: bodies[row.event_type],
  };
}
