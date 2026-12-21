import { one, rows, ensure, type DB } from "./db.ts";
import { lockOrganisation } from "./organisation-lock.ts";

// c, j and m are the conversation, job and optional reader-state aliases.
// Persisted reader state is not an organisation access grant. Current staff
// membership grants access; an explicit candidate keeps their own thread only.
export const conversationAccess = `(case when j.organisation_id is null then
  m.user_id is not null and (m.access_kind<>'support_staff' or private.has_staff_permission($2,'support'))
  else exists(select 1 from public.memberships staff where staff.organisation_id=j.organisation_id and staff.user_id=$2 and staff.role in ('owner','manager'))
  or m.access_kind='candidate' end)`;

export async function accessibleConversation(db: DB, id: string, uid: string) {
  return one(
    db,
    `select c.* from public.conversations c
    left join public.jobs j on j.id=c.job_id
    left join public.conversation_members m on m.conversation_id=c.id and m.user_id=$2
    where c.id=$1 and ${conversationAccess}`,
    [id, uid],
  );
}

/** Transaction-only: order sends/reader writes against team membership changes. */
export async function lockConversationAccess(db: DB, id: string, uid: string) {
  const hint = await one(
    db,
    `select j.organisation_id from public.conversations c
    left join public.jobs j on j.id=c.job_id where c.id=$1`,
    [id],
  );
  await lockOrganisation(db, hint?.organisation_id);
  await one(db, "select id from public.conversations where id=$1 for update", [
    id,
  ]);
  const p = await one(
    db,
    "select account_state,verification_status from public.profiles where id=$1 for share",
    [uid],
  );
  ensure(
    p?.account_state === "active" && p.verification_status !== "suspended",
    403,
    "Account access changed. Sign in again.",
  );
  const c = await accessibleConversation(db, id, uid);
  ensure(c, 404, "Conversation not found.");
  return c;
}

export async function conversationRecipients(db: DB, id: string) {
  const candidates = await rows(
    db,
    `select user_id from public.conversation_members where conversation_id=$1
    union select staff.user_id from public.conversations c join public.jobs j on j.id=c.job_id
    join public.memberships staff on staff.organisation_id=j.organisation_id
    where c.id=$1 and staff.role in ('owner','manager')`,
    [id],
  );
  const recipients: string[] = [];
  for (const { user_id } of candidates)
    if (await accessibleConversation(db, id, user_id)) recipients.push(user_id);
  return recipients;
}
