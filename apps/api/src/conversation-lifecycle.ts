import { pauseSupportResponse } from "./support-response.ts";
import { one, ensure, type DB } from "./db.ts";
import {
  accessibleConversation,
  conversationRecipients,
  lockConversationAccess,
} from "./conversation-access.ts";
import { emit, audit } from "./events.ts";
import { provisionalPolicy } from "@pitchside/contracts/policies";
import type { User } from "./auth.ts";
import { getJob } from "./domain.ts";

export const conversationLifecycleEvents = new Set([
  "conversation.closed",
  "conversation.reopened",
]);

// Explicit provisional business policy; completing a booking does not itself close chat.
export async function conversationLifecycleView(db: DB, c: any, uid: string) {
  let reason = "Only the current request manager can close this conversation.";
  let eligible = false;
  if (c.kind === "support")
    eligible = true; // Caller has current participant/staff access.
  else {
    const j = await one(
      db,
      `select j.*,exists(select 1 from public.memberships m where m.organisation_id=j.organisation_id and m.user_id=$2 and m.role in('owner','manager')) staff
      from public.jobs j where j.id=$1`,
      [c.job_id, uid],
    );
    const manager = j && (j.organisation_id ? j.staff : j.owner_id === uid);
    if (manager && c.kind === "booking") {
      const b = await one(
        db,
        "select status from public.bookings where id=$1",
        [c.booking_id],
      );
      const review = await one(
        db,
        "select 1 from public.cases where booking_id=$1 and status<>'resolved'",
        [c.booking_id],
      );
      eligible =
        !!b && ["completed", "cancelled"].includes(b.status) && !review;
      reason =
        "Keep this conversation open until the booking and any review are finished.";
    } else if (manager) {
      eligible = ["filled", "closed", "expired"].includes(j.status);
      reason =
        "Keep this conversation open while the opportunity is accepting responses.";
    }
  }
  return {
    can_close: c.state === "open" && eligible,
    can_reopen: c.state === "closed",
    close_unavailable_reason: c.state === "open" && !eligible ? reason : null,
    policy_version: provisionalPolicy.conversationLifecycleVersion,
  };
}

export async function changeConversationState(
  db: DB,
  id: string,
  u: User,
  action: "close" | "reopen",
  expectedVersion: number,
) {
  const hint = await one(
    db,
    "select job_id,booking_id from public.conversations where id=$1",
    [id],
  );
  ensure(hint, 404, "Conversation not found.");
  // Match booking lifecycle ordering; policy decisions see locked resource state.
  if (hint.booking_id)
    await one(db, "select id from public.bookings where id=$1 for update", [
      hint.booking_id,
    ]);
  if (hint.job_id) await getJob(db, hint.job_id, true);
  const c = await lockConversationAccess(db, id, u.id);
  const prior = await one(
    db,
    "select * from private.conversation_transitions where conversation_id=$1 and from_version=$2",
    [id, expectedVersion],
  );
  if (prior) {
    ensure(
      prior.actor_id === u.id && prior.action === action,
      409,
      "This conversation changed. Refresh before trying again.",
    );
    return { conversation: c, replayed: true };
  }
  ensure(
    c.lifecycle_version === expectedVersion,
    409,
    "This conversation changed. Refresh before trying again.",
  );
  const policy = await conversationLifecycleView(db, c, u.id);
  ensure(
    action === "close" ? policy.can_close : policy.can_reopen,
    409,
    action === "close"
      ? policy.close_unavailable_reason ||
          "This conversation is already closed."
      : "This conversation is already open.",
  );
  const next = await one(
    db,
    `update public.conversations set state=$2,lifecycle_version=lifecycle_version+1,
    closed_at=case when $2='closed' then clock_timestamp() else null end where id=$1 returning *`,
    [id, action === "close" ? "closed" : "open"],
  );
  if (c.kind === "support") await pauseSupportResponse(db, c.id, action);
  await db.query(
    "insert into private.conversation_transitions(conversation_id,from_version,to_version,action,actor_id,policy_version) values($1,$2,$3,$4,$5,$6)",
    [
      id,
      c.lifecycle_version,
      next.lifecycle_version,
      action,
      u.id,
      policy.policy_version,
    ],
  );
  await emit(
    db,
    action === "close" ? "conversation.closed" : "conversation.reopened",
    "conversation",
    id,
    u.id,
    await conversationRecipients(db, id),
    { lifecycle_version: next.lifecycle_version },
  );
  await audit(db, u.id, `conversation.${action}`, id, {
    lifecycle_version: next.lifecycle_version,
    policy_version: policy.policy_version,
  });
  return { conversation: next, replayed: false };
}

export async function conversationLifecycleContext(
  db: DB,
  e: any,
  uid: string,
) {
  if (
    !conversationLifecycleEvents.has(e.event_type) ||
    e.resource_type !== "conversation" ||
    !e.recipient_ids?.includes(uid) ||
    !Number.isInteger(e.metadata?.lifecycle_version)
  )
    return null;
  const c = await accessibleConversation(db, e.resource_id, uid);
  const closed = e.event_type === "conversation.closed";
  if (
    !c ||
    c.lifecycle_version !== e.metadata.lifecycle_version ||
    c.state !== (closed ? "closed" : "open")
  )
    return null;
  if (
    !(await one(
      db,
      `select 1 from private.conversation_transitions t join public.profiles p on p.id=$3
    where t.conversation_id=$1 and t.to_version=$2 and t.action=$4 and t.actor_id=$5
    and p.account_state='active' and p.verification_status<>'suspended'`,
      [c.id, c.lifecycle_version, uid, closed ? "close" : "reopen", e.actor_id],
    ))
  )
    return null;
  return {
    href: `/messages?thread=${c.id}`,
    body: closed
      ? "A conversation was closed. You can still read its history while you have access. Reopen it in Inbox if you need to follow up. Closing a conversation does not settle a booking, payment or review."
      : "A conversation was reopened. Open Inbox to continue while you have access. Messages awaiting moderation still require review.",
  };
}
