import { adminBulkHistoryRoutes } from "./admin-bulk-history.ts";
import {
  changeAccountStatus,
  requireCurrentAdministrator,
} from "./account-status.ts";
import type { Express } from "express";
import { createHash } from "node:crypto";
import { z } from "zod";
import { admin } from "./auth.ts";
import { uuid } from "./domain.ts";
import { one, rows, transaction, ensure, type DB } from "./db.ts";
import { audit, emit } from "./events.ts";

export async function awardRecognition(
  db: DB,
  badge: any,
  person: any,
  actorId: string,
  reason: string,
) {
  if (!person) return { outcome: "account_missing" };
  if (
    person.account_state !== "active" ||
    person.verification_status === "suspended"
  )
    return { outcome: "account_unavailable" };
  if (
    badge.audience !== "all" &&
    (badge.audience === "practitioner") !== person.is_practitioner
  )
    return { outcome: "audience_mismatch" };
  const existing = await one(
    db,
    "select id from private.badge_awards where badge_id=$1 and user_id=$2 and revoked_at is null",
    [badge.id, person.id],
  );
  if (existing) return { outcome: "already_awarded" };
  await db.query(
    "update private.badge_awards set blocked_by_admin=false where badge_id=$1 and user_id=$2 and blocked_by_admin",
    [badge.id, person.id],
  );
  const award = await one(
    db,
    "insert into private.badge_awards(badge_id,user_id,reason,actor_id) values($1,$2,$3,$4) returning id",
    [badge.id, person.id, reason, actorId],
  );
  await audit(db, actorId, "badge.awarded", award.id, {
    badge_id: badge.id,
    user_id: person.id,
    reason,
  });
  await emit(db, "badge.awarded", "badge_award", award.id, actorId, [
    person.id,
  ]);
  return { outcome: "awarded", id: award.id };
}
const common = {
  operation_id: uuid,
  user_ids: z
    .array(uuid)
    .min(1)
    .max(50)
    .refine(
      (v) => new Set(v).size === v.length,
      "Select each account only once",
    ),
  reason: z.string().trim().min(10).max(2000),
};
const requestShape = z.discriminatedUnion("action", [
  z.object({ ...common, action: z.literal("suspend") }).strict(),
  z.object({ ...common, action: z.literal("restore") }).strict(),
  z
    .object({ ...common, action: z.literal("award_badge"), badge_id: uuid })
    .strict(),
  z
    .object({ ...common, action: z.literal("revoke_badge"), badge_id: uuid })
    .strict(),
  z
    .object({
      ...common,
      action: z.literal("flag"),
      severity: z.enum(["low", "medium", "high"]),
    })
    .strict(),
]);
export function adminBulkRoutes(app: Express) {
  adminBulkHistoryRoutes(app);
  app.post("/api/v1/admin/users/bulk", async (req, res) => {
    const actor = admin(req),
      v = requestShape.parse(req.body);
    const ids = [...v.user_ids].sort();
    const hash = createHash("sha256")
      .update(JSON.stringify({ ...v, user_ids: ids }))
      .digest("hex");
    const result = await transaction(async (db) => {
      await db.query(
        "insert into private.admin_bulk_actions(actor_id,id,request_hash,reason) values($1,$2,$3,$4) on conflict do nothing",
        [actor.id, v.operation_id, hash, v.reason],
      );
      const receipt = await one(
        db,
        "select * from private.admin_bulk_actions where actor_id=$1 and id=$2 for update",
        [actor.id, v.operation_id],
      );
      ensure(
        receipt.request_hash === hash,
        409,
        "This operation ID was already used for a different request. Start a new action.",
      );
      // Even a cached operation result requires current MFA administrator access.
      // Status actions need exclusive profile locks; badge paths retain their
      // existing badge-before-profile order below.
      const statusAction = v.action === "suspend" || v.action === "restore";
      if (statusAction)
        await db.query(
          "select id from public.profiles where id=any($1::uuid[]) order by id for update",
          [[...new Set([...ids, actor.id])].sort()],
        );
      if (receipt.result) {
        await requireCurrentAdministrator(db, actor.id, req.authSessionId);
        return receipt.result;
      }
      const badge =
        v.action === "award_badge" || v.action === "revoke_badge"
          ? await one(
              db,
              "select * from private.marketplace_badges where id=$1 for update",
              [v.badge_id],
            )
          : null;
      const people = await rows(
        db,
        "select id,is_admin,is_practitioner,account_state,verification_status from public.profiles where id=any($1::uuid[]) order by id for share",
        [[...new Set([...ids, actor.id])].sort()],
      );
      await requireCurrentAdministrator(db, actor.id, req.authSessionId);
      if (v.action === "award_badge" || v.action === "revoke_badge")
        ensure(
          badge && (v.action === "revoke_badge" || badge.active),
          409,
          "Selected badge is missing or inactive. Refresh the badge list.",
        );
      const byId = new Map(people.map((p) => [p.id, p]));
      const results = [];
      for (const user_id of ids) {
        const person = byId.get(user_id);
        let result: any;
        if (!person) result = { outcome: "account_missing" };
        else if (statusAction)
          result = await changeAccountStatus(
            db,
            person,
            actor.id,
            v.action === "suspend",
            v.reason,
          );
        else if (v.action === "award_badge")
          result = await awardRecognition(
            db,
            badge,
            person,
            actor.id,
            v.reason,
          );
        else if (v.action === "revoke_badge") {
          const a = await one(
            db,
            "update private.badge_awards set revoked_at=now(),blocked_by_admin=true where badge_id=$1 and user_id=$2 and revoked_at is null returning id",
            [badge.id, user_id],
          );
          if (a) {
            await audit(db, actor.id, "badge.revoked", a.id, {
              reason: v.reason,
            });
            await emit(db, "badge.revoked", "badge_award", a.id, actor.id, [
              user_id,
            ]);
            result = { outcome: "revoked", id: a.id };
          } else result = { outcome: "no_active_award" };
        } else if (person.account_state !== "active")
          result = { outcome: "account_unavailable" };
        else {
          const flag = await one(
            db,
            "insert into private.moderation_flags(user_id,severity,reason,actor_id) values($1,$2,$3,$4) returning id",
            [user_id, v.severity, v.reason, actor.id],
          );
          await audit(db, actor.id, "moderation.flag_created", flag.id, {
            target: user_id,
            kind: "user",
            severity: v.severity,
          });
          result = { outcome: "flagged", id: flag.id };
        }
        results.push({ user_id, ...result });
      }
      const changed = results.filter((r) =>
        ["awarded", "revoked", "flagged", "suspended", "restored"].includes(
          r.outcome,
        ),
      ).length;
      const output = {
        operation_id: v.operation_id,
        action: v.action,
        changed,
        skipped: ids.length - changed,
        results,
      };
      await audit(db, actor.id, "admin.bulk_completed", v.operation_id, {
        action: v.action,
        selected: ids.length,
        changed,
        skipped: output.skipped,
      });
      await db.query(
        "update private.admin_bulk_actions set result=$3 where actor_id=$1 and id=$2",
        [actor.id, v.operation_id, output],
      );
      return output;
    });
    res.setHeader("Cache-Control", "no-store");
    res.json({ ...result, actor_id: actor.id });
  });
}
