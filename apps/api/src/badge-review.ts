import type { Express } from "express";
import { z } from "zod";
import { admin } from "./auth.ts";
import { requireCurrentAdministrator } from "./account-status.ts";
import { transaction, one, rows, ensure } from "./db.ts";
import { audit } from "./events.ts";
import { uuid } from "./domain.ts";
import { badgeRulesShape } from "./badge-rules.ts";
import { badgeAccountMetrics, badgeEligibility } from "./badge-eligibility.ts";
const historyQuery = z
  .object({
    page: z.coerce.number().int().min(1).max(100000).default(1),
    q: z.string().trim().max(100).default(""),
    badge: uuid.optional(),
    user: uuid.optional(),
    state: z.enum(["all", "active", "revoked", "blocked"]).default("all"),
    source: z.enum(["all", "manual", "automatic"]).default("all"),
  })
  .strict();
export function badgeReviewRoutes(app: Express) {
  app.get("/api/v1/admin/badge-awards", async (req, res) => {
    const actor = admin(req),
      v = historyQuery.parse(req.query);
    const result = await transaction(async (db) => {
      await db.query("set local statement_timeout='10s'");
      await requireCurrentAdministrator(db, actor.id, req.authSessionId);
      const args = [v.q, v.badge ?? null, v.user ?? null, v.state, v.source];
      // strpos makes user text literal, including % and _.
      const from = `from private.badge_awards a join private.marketplace_badges b on b.id=a.badge_id
        join public.profiles p on p.id=a.user_id left join public.profiles staff on staff.id=a.actor_id
        where ($1='' or strpos(lower(b.name||' '||p.full_name),lower($1))>0)
        and ($2::uuid is null or a.badge_id=$2) and ($3::uuid is null or a.user_id=$3)
        and ($4='all' or ($4='active' and a.revoked_at is null) or ($4='revoked' and a.revoked_at is not null) or ($4='blocked' and a.blocked_by_admin))
        and ($5='all' or a.source=$5)`;
      // A single statement keeps count and page on one database snapshot.
      const result = await one(
        db,
        `with matching as (select a.id,a.badge_id,a.user_id,a.reason,a.source,a.rule_revision,a.blocked_by_admin,a.created_at,a.revoked_at,
        b.name,b.active definition_active,p.full_name,staff.full_name actor_name ${from}),
        page_rows as (select * from matching order by created_at desc,id desc limit 25 offset $6)
        select (select count(*)::int from matching) total,coalesce((select jsonb_agg(to_jsonb(page_rows)||jsonb_build_object('revocation',
          (select jsonb_build_object('event',x.event,'reason',x.detail->>'reason','actor_name',rp.full_name,'at',x.created_at)
           from private.audit x left join public.profiles rp on rp.id=x.actor_id
           where x.resource_id=page_rows.id and x.event in('badge.revoked','badge.auto_revoked')
           order by x.created_at desc,x.id desc limit 1)) order by created_at desc,id desc) from page_rows),'[]'::jsonb) items`,
        [...args, (v.page - 1) * 25],
      );
      await audit(db, actor.id, "badge.history_viewed", v.badge ?? null, {
        page: v.page,
        state: v.state,
        source: v.source,
        user_id: v.user ?? null,
        search_used: !!v.q,
      });
      return { ...result, page: v.page, page_size: 25 };
    });
    res.json(result);
  });
  app.post("/api/v1/admin/badges/:id/rules/preview", async (req, res) => {
    const actor = admin(req),
      id = uuid.parse(req.params.id);
    const v = z
      .object({
        revision: z.number().int().nonnegative(),
        automatic: z.boolean(),
        rules: badgeRulesShape,
        after: uuid.optional(),
      })
      .strict()
      .parse(req.body);
    ensure(
      !v.automatic || v.rules.length > 0,
      400,
      "Add at least one rule before enabling automatic awards",
    );
    const result = await transaction(async (db) => {
      await db.query("set local statement_timeout='10s'");
      const b = await one(
        db,
        "select * from private.marketplace_badges where id=$1 for share",
        [id],
      );
      ensure(b, 404, "Badge not found");
      await requireCurrentAdministrator(db, actor.id, req.authSessionId);
      ensure(
        b.rule_revision === v.revision,
        409,
        "Rules changed in another session. Refresh before previewing.",
      );
      ensure(
        b.audience === "practitioner" ||
          !v.rules.some((r) =>
            ["review_count", "average_rating"].includes(r.metric),
          ),
        400,
        "Review rules apply to practitioner badges only",
      );
      const people = await rows(
        db,
        `select ${badgeAccountMetrics},
        (select a.source from private.badge_awards a where a.badge_id=$2 and a.user_id=p.id and a.revoked_at is null) current_source,
        exists(select 1 from private.badge_awards a where a.badge_id=$2 and a.user_id=p.id and a.blocked_by_admin) blocked
        from public.profiles p where ($1::uuid is null or p.id>$1) order by p.id limit 51`,
        [v.after ?? null, id],
      );
      const items = people.slice(0, 50).map((p) => {
        const eligibility = badgeEligibility(p, b.audience, v.rules);
        const outcome =
          !b.active || !v.automatic
            ? "paused"
            : p.current_source === "manual"
              ? "manual_unchanged"
              : p.current_source === "automatic"
                ? eligibility.eligible
                  ? "keep"
                  : "remove"
                : !eligibility.eligible
                  ? "ineligible"
                  : p.blocked
                    ? "blocked"
                    : "award";
        return {
          user_id: p.id,
          full_name: p.full_name,
          ...eligibility,
          current_source: p.current_source,
          blocked: p.blocked,
          outcome,
        };
      });
      await audit(db, actor.id, "badge.rules_previewed", id, {
        rule_revision: v.revision,
        rules: v.rules,
        automatic: v.automatic,
        after: v.after ?? null,
        checked: items.length,
      });
      return {
        items,
        checked: items.length,
        next_cursor: people.length > 50 ? items.at(-1)!.user_id : null,
        definition_active: b.active,
        automatic: v.automatic,
        rule_revision: b.rule_revision,
        as_of: new Date().toISOString(),
      };
    });
    res.json(result);
  });
}
