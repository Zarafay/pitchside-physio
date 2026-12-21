import { one, rows, pool, transaction, type DB } from "./db.ts";
import { lockOrganisation } from "./organisation-lock.ts";
import { validInvitation } from "./invitation-context.ts";
import { emit } from "./events.ts";
export async function invitationOwners(db: DB, org: string): Promise<string[]> {
  return (
    await rows(
      db,
      "select user_id from public.memberships where organisation_id=$1 and role='owner'",
      [org],
    )
  ).map((m) => m.user_id);
}
export async function emitInvitation(
  db: DB,
  type: string,
  i: any,
  actor: string | null,
) {
  await emit(
    db,
    type,
    "organisation",
    i.organisation_id,
    actor,
    [
      ...(await invitationOwners(db, i.organisation_id)),
      ...(i.invitee_id ? [i.invitee_id] : []),
    ],
    { invitation_id: i.id, generation: i.generation },
  );
}
export async function maintainInvitations() {
  const candidates = await rows(
    pool,
    `select i.id,i.organisation_id from public.organisation_invites i where i.status='pending' and (
    i.expires_at<=clock_timestamp()
    or not exists(select 1 from public.memberships m join public.profiles p on p.id=m.user_id where m.organisation_id=i.organisation_id and m.user_id=i.inviter_id and m.role='owner' and p.verification_status<>'suspended')
    or (i.invitee_id is null and exists(select 1 from public.profiles p where lower(p.email)=i.invitee_email)))
    order by i.expires_at,i.id limit 100`,
  );
  for (const hint of candidates)
    await transaction(async (db) => {
      await lockOrganisation(db, hint.organisation_id);
      const i = await one(
        db,
        "select *,expires_at<=clock_timestamp() expired from public.organisation_invites where id=$1 for update",
        [hint.id],
      );
      if (!i || i.status !== "pending") return;
      if (!(await validInvitation(db, i))) {
        const status = i.expired ? "expired" : "revoked";
        await db.query(
          "update public.organisation_invites set status=$2,responded_at=now() where id=$1",
          [i.id, status],
        );
        await emitInvitation(db, `organisation.invite_${status}`, i, null);
      } else if (!i.invitee_id) {
        const p = await one(
          db,
          "select id from public.profiles where lower(email)=$1",
          [i.invitee_email],
        );
        if (!p) return;
        await db.query(
          "update public.organisation_invites set invitee_id=$2 where id=$1",
          [i.id, p.id],
        );
        // Replay the same committed invitation event for the newly created inbox.
        // Unique event/destination keys preserve the existing address email intent.
        // Its UUID can sort before the committed cursor. Revisit the audience and
        // fence old publications; completed inbox/address intents remain unique.
        await db.query(
          `update private.outbox set recipient_ids=array_append(recipient_ids,$2::uuid),processed_at=null,fanout_after=null,attempts=attempts+1,fanout_updated_at=clock_timestamp() where metadata->>'invitation_id'=$1 and metadata->>'generation'=$3::text and event_type in ('organisation.invited','organisation.invite_resent') and not ($2::uuid=any(recipient_ids))`,
          [i.id, p.id, i.generation],
        );
      }
    });
}
