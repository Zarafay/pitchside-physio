import { provisionalPolicy as policy } from "@pitchside/contracts/policies";
import {
  providerDeadlineState,
  isProviderDeadlinePhase,
  providerResponseStatuses,
} from "@pitchside/contracts/provider-dispute-deadlines";
import { one, rows, type DB } from "../db.ts";
import { admins, emit } from "../events.ts";

export const providerDeadlineEvents = new Set([
  "chargeback.deadline_reminder",
  "chargeback.deadline_passed",
]);
const responseSQL = providerResponseStatuses.map((s) => `'${s}'`).join(",");
// Alias is a fixed source-code identifier, never request input. Read-time state
// also powers the admin filters, so the queue does not wait for the scheduler.
export function providerDeadlineStateSQL(alias = "d") {
  return `case when ${alias}.status not in(${responseSQL}) or ${alias}.id is null then 'not_required'
    when ${alias}.evidence_due_at is null then 'missing'
    when ${alias}.evidence_due_at<=clock_timestamp() then 'overdue'
    ${[...policy.providerDisputeReminderHours]
      .sort((a, b) => a - b)
      .map(
        (h) =>
          `when ${alias}.evidence_due_at<=clock_timestamp()+interval '${h} hours' then '${h}h'`,
      )
      .join(" ")}
    else 'scheduled' end`;
}
function receiptKey(d: any, phase: string) {
  return `chargeback.deadline:${d.id}:${d.revision}:${phase}:${policy.providerDisputeDeadlinePolicyVersion}`;
}
export async function scheduleProviderDisputeDeadlines(
  db: DB,
  disputeId?: string,
) {
  const recipients = await admins(db, "finance");
  if (!recipients.length) return 0; // Do not consume the reminder before an admin exists.
  const candidates = await rows(
    db,
    `select d.* from private.provider_disputes d
    where d.status in(${responseSQL}) and d.evidence_due_at<=clock_timestamp()+($2*interval '1 hour')
      and ($1::text is null or d.id=$1)
      and not exists(select 1 from private.schedule_receipts r where r.key=
        'chargeback.deadline:'||d.id||':'||d.revision||':'||(${providerDeadlineStateSQL()})||':'||$3)
    order by d.evidence_due_at,d.id for update of d skip locked limit 100`,
    [
      disputeId || null,
      Math.max(...policy.providerDisputeReminderHours),
      policy.providerDisputeDeadlinePolicyVersion,
    ],
  );
  let count = 0;
  for (const d of candidates) {
    const phase = providerDeadlineState(
      d,
      (await one(db, "select clock_timestamp() now")).now,
    );
    if (!isProviderDeadlinePhase(phase)) continue;
    const receipt = await one(
      db,
      "insert into private.schedule_receipts(key) values($1) on conflict do nothing returning key",
      [receiptKey(d, phase)],
    );
    if (!receipt) continue;
    await emit(
      db,
      phase === "overdue"
        ? "chargeback.deadline_passed"
        : "chargeback.deadline_reminder",
      "operations",
      d.case_id,
      null,
      recipients,
      {
        dispute_id: d.id,
        dispute_revision: d.revision,
        evidence_due_at: new Date(d.evidence_due_at).toISOString(),
        deadline_phase: phase,
        policy_version: policy.providerDisputeDeadlinePolicyVersion,
      },
    );
    count++;
  }
  return count;
}

export async function providerDeadlineContext(db: DB, e: any, userId: string) {
  if (
    !providerDeadlineEvents.has(e.event_type) ||
    e.resource_type !== "operations" ||
    !e.recipient_ids.includes(userId) ||
    e.metadata?.policy_version !== policy.providerDisputeDeadlinePolicyVersion
  )
    return null;
  const d = await one(
    db,
    `select d.*,clock_timestamp() db_now from private.provider_disputes d
    where d.id=$1 and d.case_id=$2 and exists(select 1 from public.profiles where id=$3 and private.has_staff_permission(id,'finance'))`,
    [e.metadata.dispute_id || null, e.resource_id, userId],
  );
  if (
    !d ||
    d.revision !== e.metadata.dispute_revision ||
    !d.evidence_due_at ||
    new Date(d.evidence_due_at).toISOString() !== e.metadata.evidence_due_at
  )
    return null;
  const phase = providerDeadlineState(d, d.db_now);
  if (
    !isProviderDeadlinePhase(phase) ||
    phase !== e.metadata.deadline_phase ||
    (phase === "overdue") !== (e.event_type === "chargeback.deadline_passed")
  )
    return null;
  const deadline = new Intl.DateTimeFormat("en-IE", {
    timeZone: "Europe/Dublin",
    dateStyle: "medium",
    timeStyle: "short",
  }).format(d.evidence_due_at);
  return {
    href: `/admin?tab=cases&q=${d.case_id}`,
    body:
      phase === "overdue"
        ? `The recorded provider evidence deadline has passed: ${deadline} (Ireland time). The latest snapshot still requests a response. Check the provider's current status and available actions urgently. This alert does not decide the dispute, refund or payout.`
        : `A provider evidence response is due by ${deadline} (Ireland time), within ${Number.parseInt(phase, 10)} hours. Review the private case and verify the current deadline in the provider dashboard. Evidence has not been submitted by this reminder.`,
  };
}
