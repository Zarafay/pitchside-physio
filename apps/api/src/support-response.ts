import { one, rows, type DB } from "./db.ts";
import { emit, admins, audit } from "./events.ts";
import { provisionalPolicy } from "@pitchside/contracts/policies";
import { commitSupportTransition } from "./support-cases.ts";
const active = (status: string) =>
  status === "open" || status === "in_progress";
export async function startSupportResponse(
  db: DB,
  id: string,
  increment = false,
) {
  const c = await one(
    db,
    `update private.support_cases set response_phase=response_phase+$2,
 response_started_at=clock_timestamp(),response_due_at=clock_timestamp()+$3*interval '1 hour',response_paused_seconds=null,
 response_hours=$3,response_policy_version=$4 where id=$1 returning *`,
    [
      id,
      increment ? 1 : 0,
      provisionalPolicy.supportResponseHours,
      provisionalPolicy.supportResponsePolicyVersion,
    ],
  );
  await db.query(
    `insert into private.support_response_phases(case_id,phase,started_at,initial_due_at,hours,policy_version)
 values($1,$2,$3,$4,$5,$6)`,
    [
      id,
      c.response_phase,
      c.response_started_at,
      c.response_due_at,
      c.response_hours,
      c.response_policy_version,
    ],
  );
  // Staff can reopen a case while its conversation remains closed. Keep its clock paused.
  if (
    c.conversation_id &&
    (await one(
      db,
      "select 1 from public.conversations where id=$1 and state='closed'",
      [c.conversation_id],
    ))
  )
    await pauseSupportResponse(db, c.conversation_id, "close");
}
export async function changeSupportResponseState(db: DB, c: any, next: string) {
  if (active(c.status) === active(next)) return;
  if (active(next)) await startSupportResponse(db, c.id, true);
  else
    await db.query(
      `update private.support_cases set response_phase=response_phase+1,response_due_at=null,response_paused_seconds=null where id=$1`,
      [c.id],
    );
}
// Called while the conversation is locked, before a lifecycle command commits.
export async function pauseSupportResponse(
  db: DB,
  conversationId: string,
  action: "close" | "reopen",
) {
  const c = await one(
    db,
    "select * from private.support_cases where conversation_id=$1 for update",
    [conversationId],
  );
  if (!c || !active(c.status)) return;
  if (action === "close")
    await db.query(
      `update private.support_cases set response_paused_seconds=greatest(0,extract(epoch from(response_due_at-clock_timestamp()))),response_due_at=null where id=$1 and response_due_at is not null`,
      [c.id],
    );
  else
    await db.query(
      `update private.support_cases set response_due_at=clock_timestamp()+response_paused_seconds*interval '1 second',response_paused_seconds=null where id=$1 and response_paused_seconds is not null`,
      [c.id],
    );
}
// One processing receipt per released message prevents a later replay from advancing another phase.
export async function recordSupportReply(
  db: DB,
  messageId: string,
  conversationId: string,
) {
  const c = await one(
    db,
    "select * from private.support_cases where conversation_id=$1 for update",
    [conversationId],
  );
  if (!c) return;
  const m = await one(
    db,
    `select m.author_id,private.has_staff_permission(p.id,'support') is_admin from public.messages m join public.profiles p on p.id=m.author_id
 join public.conversation_members cm on cm.conversation_id=m.conversation_id and cm.user_id=m.author_id
 where m.id=$1 and m.conversation_id=$2 and m.status='released' and p.account_state='active' and p.verification_status<>'suspended'
 and ((m.author_id=$3 and cm.access_kind='participant') or(private.has_staff_permission(p.id,'support') and cm.access_kind='support_staff'))`,
    [messageId, conversationId, c.requester_id],
  );
  if (!m) return;
  if (
    !(await one(
      db,
      "insert into private.support_response_messages(message_id,case_id) values($1,$2) on conflict do nothing returning message_id",
      [messageId, c.id],
    ))
  )
    return;
  let next = c.status;
  if (m.author_id === c.requester_id) {
    if (c.status === "waiting_on_requester") next = "in_progress";
    else if (c.status === "resolved") next = "open";
  } else if (m.is_admin && active(c.status)) next = "waiting_on_requester";
  if (next !== c.status)
    await commitSupportTransition(db, c, m.author_id, {
      action: "status",
      status: next,
      reason:
        m.author_id === c.requester_id
          ? "Requester replied in the support conversation."
          : "Support staff replied in the conversation.",
    });
}
export async function scheduleSupportResponses(db: DB, caseId?: string) {
  const candidates = await rows(
    db,
    `select c.id,c.conversation_id from private.support_cases c
 where c.response_due_at<=clock_timestamp() and status in('open','in_progress') and ($1::uuid is null or id=$1)
 and (c.contact_id is not null or exists(select 1 from public.conversations cv
 join public.conversation_members m on m.conversation_id=cv.id join public.profiles p on p.id=c.requester_id
 where cv.id=c.conversation_id and cv.state='open' and m.user_id=c.requester_id and m.access_kind='participant'
 and p.account_state='active' and p.verification_status<>'suspended'))
 and not exists(select 1 from private.support_response_reminders r where r.case_id=c.id and r.phase=c.response_phase)
 order by response_due_at,id limit 100`,
    [caseId ?? null],
  );
  let emitted = 0;
  for (const hint of candidates) {
    if (
      hint.conversation_id &&
      !(await one(
        db,
        "select id from public.conversations where id=$1 and state='open' for update skip locked",
        [hint.conversation_id],
      ))
    )
      continue;
    const c = await one(
      db,
      `select * from private.support_cases where id=$1 and response_due_at<=clock_timestamp()
   and response_paused_seconds is null and status in('open','in_progress') for update skip locked`,
      [hint.id],
    );
    if (
      !c ||
      (await one(
        db,
        "select 1 from private.support_response_reminders where case_id=$1 and phase=$2",
        [c.id, c.response_phase],
      ))
    )
      continue;
    if (
      c.requester_id &&
      !(await one(
        db,
        `select 1 from public.profiles p join public.conversation_members m on m.user_id=p.id
   where p.id=$1 and p.account_state='active' and p.verification_status<>'suspended' and m.conversation_id=$2 and m.access_kind='participant'`,
        [c.requester_id, c.conversation_id],
      ))
    )
      continue;
    const recipients = await admins(db, "support");
    if (!recipients.length) continue;
    await emit(
      db,
      "support.response_overdue",
      "support_case",
      c.id,
      null,
      recipients,
      { response_phase: c.response_phase },
    );
    const e = await one(
      db,
      "select id from private.outbox where event_type='support.response_overdue' and resource_id=$1 and metadata->>'response_phase'=$2",
      [c.id, String(c.response_phase)],
    );
    await db.query(
      "insert into private.support_response_reminders(case_id,phase,due_at,event_id) values($1,$2,$3,$4)",
      [c.id, c.response_phase, c.response_due_at, e.id],
    );
    await audit(db, null, "support.response_overdue", c.id, {
      response_phase: c.response_phase,
      policy_version: c.response_policy_version,
    });
    emitted++;
  }
  return emitted;
}
export async function supportOverdueContext(db: DB, e: any, uid: string) {
  if (
    e.event_type !== "support.response_overdue" ||
    e.resource_type !== "support_case" ||
    e.actor_id !== null ||
    !e.recipient_ids?.includes(uid) ||
    !Number.isSafeInteger(e.metadata?.response_phase)
  )
    return null;
  const c = await one(
    db,
    `select c.id from private.support_cases c join private.support_response_reminders r on r.case_id=c.id
 where r.event_id=$1 and c.id=$2 and r.phase=$3 and private.can_read_support_overdue($1,$4)`,
    [e.id, e.resource_id, e.metadata.response_phase, uid],
  );
  return c
    ? {
        href: `/support-cases?id=${c.id}`,
        body: "A support case has passed its saved team response target. Open the secure support workspace to review it. No enquiry content is included in this email.",
      }
    : null;
}
