import { pool, one, rows, transaction, type DB, ensure } from "./db.ts";
import { lockOrganisation } from "./organisation-lock.ts";
import { validOwnership } from "./ownership-context.ts";
import { emit, audit } from "./events.ts";
import {
  teamConversationSnapshot,
  recordConversationAccessChange,
} from "./conversation-access-notices.ts";
export async function finishOwnership(
  db: DB,
  r: any,
  status: "accepted" | "declined" | "revoked" | "expired",
  actor: string | null,
) {
  if (status === "accepted") {
    await rows(
      db,
      "select id from public.profiles where id=any($1::uuid[]) order by id for share",
      [[r.proposer_id, r.target_id]],
    );
    ensure(
      await validOwnership(db, r),
      409,
      "This handover expired or team access changed. Ask the current owner for a new request.",
    );
    const conversationsBefore = await teamConversationSnapshot(
      db,
      r.organisation_id,
      r.target_id,
    );
    await db.query(
      "update public.memberships set role=case when user_id=$2 then 'manager' else 'owner' end where organisation_id=$1 and user_id in($2,$3)",
      [r.organisation_id, r.proposer_id, r.target_id],
    );
    await recordConversationAccessChange(
      db,
      r.organisation_id,
      r.target_id,
      actor,
      conversationsBefore,
    );
  }
  await db.query(
    "update private.ownership_requests set status=$2,responded_at=clock_timestamp() where id=$1",
    [r.id, status],
  );
  await emit(
    db,
    `organisation.ownership_${status}`,
    "organisation",
    r.organisation_id,
    actor,
    [r.proposer_id, r.target_id],
    { ownership_request_id: r.id },
  );
  await audit(
    db,
    actor,
    `organisation.ownership_${status}`,
    r.organisation_id,
    { ownership_request_id: r.id },
  );
}
export async function maintainOwnership() {
  const candidates = await rows(
    pool,
    `select r.id,r.organisation_id from private.ownership_requests r where r.status='pending' and (
    r.expires_at<=clock_timestamp()
    or (select count(*) from public.memberships where organisation_id=r.organisation_id and role='owner')<>1
    or not exists(select 1 from public.memberships m join public.profiles p on p.id=m.user_id where m.organisation_id=r.organisation_id and m.user_id=r.proposer_id and m.role='owner' and m.revision=r.proposer_revision and p.verification_status<>'suspended')
    or not exists(select 1 from public.memberships m join public.profiles p on p.id=m.user_id where m.organisation_id=r.organisation_id and m.user_id=r.target_id and m.role in ('manager','finance') and m.revision=r.target_revision and p.verification_status<>'suspended')) order by r.expires_at,r.id limit 100`,
  );
  for (const hint of candidates)
    await transaction(async (db) => {
      await lockOrganisation(db, hint.organisation_id);
      const r = await one(
        db,
        "select *,expires_at<=clock_timestamp() expired from private.ownership_requests where id=$1 for update",
        [hint.id],
      );
      if (!r || r.status !== "pending" || (await validOwnership(db, r))) return;
      await finishOwnership(db, r, r.expired ? "expired" : "revoked", null);
    });
}
