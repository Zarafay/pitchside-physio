import { one, rows, type DB } from "./db.ts";
import { conversationAccess } from "./conversation-access.ts";
import { emit } from "./events.ts";

// Caller holds the organisation lock across both snapshots and membership change.
// Candidate access survives a staff demotion and must not produce a false loss.
export async function teamConversationSnapshot(
  db: DB,
  org: string,
  uid: string,
) {
  return (
    await rows(
      db,
      `select c.id from public.conversations c
    join public.jobs j on j.id=c.job_id
    left join public.conversation_members m on m.conversation_id=c.id and m.user_id=$2
    where j.organisation_id=$1 and ${conversationAccess}`,
      [org, uid],
    )
  ).map((r) => r.id as string);
}

export async function recordConversationAccessChange(
  db: DB,
  org: string,
  uid: string,
  actor: string | null,
  before: string[],
) {
  const after = await teamConversationSnapshot(db, org, uid);
  const prior = new Set(before),
    current = new Set(after);
  const gained = after.filter((id) => !prior.has(id)).length;
  const lost = before.filter((id) => !current.has(id)).length;
  if (!gained && !lost) return;
  const receipt = await one(
    db,
    `insert into private.conversation_access_changes
    (organisation_id,user_id,actor_id,gained,lost) values($1,$2,$3,$4,$5) returning id`,
    [org, uid, actor, gained, lost],
  );
  // Profile-scoped security receipt stays readable after organisation access ends.
  // One notice per membership transition, rather than an email for every thread.
  await emit(db, "conversation.access_changed", "profile", uid, actor, [uid], {
    access_change_id: receipt.id,
  });
}

export async function conversationAccessNoticeContext(
  db: DB,
  e: any,
  uid: string,
) {
  if (
    e.event_type !== "conversation.access_changed" ||
    e.resource_type !== "profile" ||
    e.resource_id !== uid ||
    !e.recipient_ids?.includes(uid) ||
    typeof e.metadata?.access_change_id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      e.metadata.access_change_id,
    )
  )
    return null;
  const receipt = await one(
    db,
    `select 1 from private.conversation_access_changes r
    join public.profiles p on p.id=r.user_id
    where r.id=$1 and r.user_id=$2 and r.actor_id is not distinct from $3::uuid
    and p.account_state='active' and p.verification_status<>'suspended'`,
    [e.metadata.access_change_id, uid, e.actor_id],
  );
  if (!receipt) return null;
  return {
    href: "/messages",
    body: "Your team conversation access changed. Open Inbox to see the conversations you can currently access. Your other team and practitioner conversations follow their own access permissions.",
  };
}
