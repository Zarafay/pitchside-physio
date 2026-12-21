import { badgeAccountMetrics, badgeEligibility } from "./badge-eligibility.ts";
import { requireCurrentAdministrator } from "./account-status.ts";
import type { Express } from "express";
import { z } from "zod";
import { badgeMetrics } from "@pitchside/contracts/badge-rules";
import { admin } from "./auth.ts";
import { uuid } from "./domain.ts";
import { one, rows, transaction, ensure } from "./db.ts";
import { audit, emit } from "./events.ts";
const ruleShape = z
  .object({
    metric: z.enum([
      "completed_bookings",
      "review_count",
      "average_rating",
      "account_days",
    ]),
    minimum: z.number().positive(),
  })
  .strict()
  .superRefine((r, ctx) => {
    if (
      r.minimum > badgeMetrics[r.metric].max ||
      (r.metric !== "average_rating" && !Number.isInteger(r.minimum)) ||
      (r.metric === "average_rating" &&
        Math.abs(r.minimum * 10 - Math.round(r.minimum * 10)) > 1e-8)
    )
      ctx.addIssue({
        code: "custom",
        message: "Use a valid threshold for this metric",
      });
  });
export const badgeRulesShape = z
  .array(ruleShape)
  .max(3)
  .superRefine((rules, ctx) => {
    if (new Set(rules.map((r) => r.metric)).size !== rules.length)
      ctx.addIssue({ code: "custom", message: "Use each metric only once" });
    if (
      rules.some((r) => r.metric === "average_rating") &&
      !rules.some((r) => r.metric === "review_count")
    )
      ctx.addIssue({
        code: "custom",
        message: "Rating rules also require a minimum published review count",
      });
  });
const reason = z.string().trim().min(10).max(2000);
export function badgeRuleRoutes(app: Express) {
  app.post("/api/v1/admin/badges/:id/rules", async (req, res) => {
    const actor = admin(req),
      id = uuid.parse(req.params.id);
    const v = z
      .object({
        revision: z.number().int().nonnegative(),
        automatic: z.boolean(),
        rules: badgeRulesShape,
        reason,
      })
      .strict()
      .parse(req.body);
    ensure(
      !v.automatic || v.rules.length > 0,
      400,
      "Add at least one rule before enabling automatic awards",
    );
    await transaction(async (db) => {
      const b = await one(
        db,
        "select * from private.marketplace_badges where id=$1 for update",
        [id],
      );
      ensure(b, 404, "Badge not found");
      await requireCurrentAdministrator(db, actor.id, req.authSessionId);
      ensure(
        b.rule_revision === v.revision,
        409,
        "Rules changed in another session. Refresh before saving.",
      );
      ensure(
        b.audience === "practitioner" ||
          !v.rules.some((r) =>
            ["review_count", "average_rating"].includes(r.metric),
          ),
        400,
        "Review rules apply to practitioner badges only",
      );
      await db.query(
        `update private.marketplace_badges set rules=$2,automatic=$3,rule_revision=rule_revision+1,
        next_evaluation_at=now(),evaluation_cursor=null,evaluation_started_at=null,evaluation_completed_at=null,
        evaluated_count=0,awarded_count=0,revoked_count=0 where id=$1`,
        [id, JSON.stringify(v.rules), v.automatic],
      );
      await audit(db, actor.id, "badge.rules_changed", id, v);
    });
    res.json({ updated: true });
  });
  app.post("/api/v1/admin/badges/:id/evaluate", async (req, res) => {
    const actor = admin(req),
      id = uuid.parse(req.params.id),
      v = z.object({ reason }).strict().parse(req.body);
    await transaction(async (db) => {
      const b = await one(
        db,
        "select * from private.marketplace_badges where id=$1 for update",
        [id],
      );
      ensure(b, 404, "Badge not found");
      await requireCurrentAdministrator(db, actor.id, req.authSessionId);
      ensure(
        b.automatic && b.active,
        409,
        "Enable automatic rules on an active badge first",
      );
      ensure(
        !b.evaluation_started_at || b.evaluation_completed_at,
        409,
        "An evaluation is already in progress",
      );
      await db.query(
        "update private.marketplace_badges set next_evaluation_at=now(),evaluation_cursor=null,evaluation_started_at=null,evaluation_completed_at=null,evaluated_count=0,awarded_count=0,revoked_count=0 where id=$1",
        [id],
      );
      await audit(db, actor.id, "badge.evaluation_requested", id, v);
    });
    res.status(202).json({ queued: true });
  });
}
// One locked badge / 50 accounts per transaction. Cursor and results commit with
// awards, so concurrent workers and restarts cannot skip a partially applied batch.
export async function evaluateBadgeRules() {
  return transaction(async (db) => {
    await db.query("set local statement_timeout='10s'");
    const b = await one(
      db,
      `select * from private.marketplace_badges where active and automatic and next_evaluation_at<=now()
      order by next_evaluation_at,id for update skip locked limit 1`,
    );
    if (!b) return { checked: 0, awarded: 0, revoked: 0 };
    const rules = badgeRulesShape.parse(b.rules);
    const people = await rows(
      db,
      `select ${badgeAccountMetrics}
      from public.profiles p where ($1::uuid is null or p.id>$1) order by p.id limit 50 for share of p`,
      [b.evaluation_cursor],
    );
    let awarded = 0,
      revoked = 0;
    for (const p of people) {
      const { eligible } = badgeEligibility(p, b.audience, rules);
      if (eligible) {
        const a = await one(
          db,
          `insert into private.badge_awards(badge_id,user_id,reason,source,rule_revision)
          select $1,$2,'Automatic recognition rules met','automatic',$3 where not exists
          (select 1 from private.badge_awards where badge_id=$1 and user_id=$2 and blocked_by_admin)
          on conflict(badge_id,user_id) where revoked_at is null do nothing returning id`,
          [b.id, p.id, b.rule_revision],
        );
        if (a) {
          awarded++;
          await audit(db, null, "badge.auto_awarded", a.id, {
            badge_id: b.id,
            user_id: p.id,
            rule_revision: b.rule_revision,
          });
          await emit(db, "badge.awarded", "badge_award", a.id, null, [p.id]);
        }
      } else {
        const a = await one(
          db,
          "update private.badge_awards set revoked_at=now() where badge_id=$1 and user_id=$2 and source='automatic' and revoked_at is null returning id",
          [b.id, p.id],
        );
        if (a) {
          revoked++;
          await audit(db, null, "badge.auto_revoked", a.id, {
            badge_id: b.id,
            user_id: p.id,
            rule_revision: b.rule_revision,
          });
          await emit(db, "badge.revoked", "badge_award", a.id, null, [p.id]);
        }
      }
    }
    const done = people.length < 50;
    await db.query(
      `update private.marketplace_badges set evaluation_started_at=case when evaluation_completed_at is not null then now() else coalesce(evaluation_started_at,now()) end,
      evaluation_completed_at=case when $3 then now() else null end,evaluation_cursor=$2,
      evaluated_count=case when evaluation_completed_at is not null then 0 else evaluated_count end+$4,
      awarded_count=case when evaluation_completed_at is not null then 0 else awarded_count end+$5,
      revoked_count=case when evaluation_completed_at is not null then 0 else revoked_count end+$6,
      next_evaluation_at=case when $3 then now()+interval '24 hours' else now() end where id=$1`,
      [
        b.id,
        done ? null : people.at(-1).id,
        done,
        people.length,
        awarded,
        revoked,
      ],
    );
    return { checked: people.length, awarded, revoked };
  });
}
