import { badgeReviewRoutes } from "./badge-review.ts";
import {
  editorialRoutes,
  recordEditorialChange,
} from "./editorial-notifications.ts";
import { requireCurrentAdministrator } from "./account-status.ts";
import { recognitionBadges } from "./recognition.ts";
import { articleRoutes } from "./articles.ts";
import { policyPageRoutes } from "./policy-pages.ts";
import { adminFlagRoutes } from "./admin-flags.ts";
import { marketplaceSettingsRoutes } from "./marketplace-settings.ts";
import { adminBulkRoutes, awardRecognition } from "./admin-bulk-actions.ts";
import { badgeRuleRoutes } from "./badge-rules.ts";
import { contentMediaRoutes, checkContentMedia } from "./content-media.ts";
import type { Express } from "express";
import { z } from "zod";
import { admin, user } from "./auth.ts";
import { pool, one, rows, transaction, ensure } from "./db.ts";
import { audit, emit } from "./events.ts";
import { uuid } from "./domain.ts";
import {
  contentFields,
  contentDefaults,
} from "@pitchside/contracts/site-content";

const reason = z.string().trim().min(10).max(2000);
const content = z
  .record(z.string(), z.string().max(4000))
  .superRefine((values, ctx) => {
    for (const [key, value] of Object.entries(values)) {
      const field = contentFields[key];
      if (!field)
        ctx.addIssue({
          code: "custom",
          message: "Unknown content field",
          path: [key],
        });
      else if (
        field.kind === "image" &&
        value &&
        !/^media:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
          value,
        ) &&
        !/^https:\/\/res\.cloudinary\.com\/[\w/-]+(?:\.[\w]+)?(?:\?[^\s]*)?$/.test(
          value,
        )
      )
        ctx.addIssue({
          code: "custom",
          message:
            "Choose an uploaded image, use a Cloudinary HTTPS image URL or leave blank",
          path: [key],
        });
      else if (field.kind !== "image" && !value.trim())
        ctx.addIssue({
          code: "custom",
          message: "Text cannot be blank",
          path: [key],
        });
    }
  });
export function adminContentTrustRoutes(app: Express) {
  editorialRoutes(app);
  policyPageRoutes(app);
  articleRoutes(app);
  contentMediaRoutes(app);
  adminFlagRoutes(app);
  marketplaceSettingsRoutes(app);
  badgeRuleRoutes(app);
  badgeReviewRoutes(app);
  adminBulkRoutes(app);
  app.get("/api/v1/content", async (_req, res) => {
    const row = await one(
      pool,
      "select published,published_at from private.site_content where id",
    );
    res.setHeader("Cache-Control", "no-store");
    res.json({
      values: { ...contentDefaults, ...row.published },
      published_at: row.published_at,
    });
  });
  app.get("/api/v1/admin/content", async (req, res) => {
    admin(req);
    const row = await one(pool, "select * from private.site_content where id");
    res.json({
      ...row,
      fields: contentFields,
      history: await rows(
        pool,
        "select id,revision,created_at from private.site_content_history order by revision desc limit 20",
      ),
    });
  });
  app.post("/api/v1/admin/content", async (req, res) => {
    const actor = admin(req),
      v = z
        .object({
          revision: z.number().int().nonnegative(),
          values: content,
          action: z.enum(["draft", "publish"]),
          reason,
        })
        .strict()
        .parse(req.body);
    const result = await transaction(async (db) => {
      const current = await one(
        db,
        "select * from private.site_content where id for update",
      );
      ensure(
        current.revision === v.revision,
        409,
        "Content changed in another session. Reload before saving.",
      );
      await requireCurrentAdministrator(db, actor.id, req.authSessionId);
      await checkContentMedia(db, v.values);
      const next = await one(
        db,
        "update private.site_content set revision=revision+1,draft=$1,published=case when $2 then $1 else published end,published_at=case when $2 then now() else published_at end,updated_at=now() where id returning revision",
        [v.values, v.action === "publish"],
      );
      if (v.action === "publish")
        await db.query(
          "insert into private.site_content_history(revision,content,actor_id) values($1,$2,$3)",
          [next.revision, v.values, actor.id],
        );
      await audit(db, actor.id, `content.${v.action}`, null, {
        revision: next.revision,
        reason: v.reason,
        keys: Object.keys(v.values),
      });
      await recordEditorialChange(
        db,
        "content",
        "site",
        next.revision,
        v.action,
        actor.id,
      );
      return next;
    });
    res.json(result);
  });
  app.post("/api/v1/admin/content/restore", async (req, res) => {
    const actor = admin(req),
      v = z
        .object({
          revision: z.number().int().nonnegative(),
          history_id: uuid,
          reason,
        })
        .strict()
        .parse(req.body);
    await transaction(async (db) => {
      const current = await one(
        db,
        "select revision from private.site_content where id for update",
      );
      ensure(
        current.revision === v.revision,
        409,
        "Content changed. Reload before restoring.",
      );
      await requireCurrentAdministrator(db, actor.id, req.authSessionId);
      const old = await one(
        db,
        "select content from private.site_content_history where id=$1",
        [v.history_id],
      );
      ensure(old, 404, "Revision not found");
      await checkContentMedia(db, old.content);
      await db.query(
        "update private.site_content set draft=$1,revision=revision+1,updated_at=now() where id",
        [old.content],
      );
      await recordEditorialChange(
        db,
        "content",
        "site",
        current.revision + 1,
        "restore",
        actor.id,
        v.history_id,
      );
      await audit(db, actor.id, "content.restore_draft", v.history_id, {
        reason: v.reason,
      });
    });
    res.json({ restored: true });
  });
  app.get("/api/v1/admin/badges", async (req, res) => {
    admin(req);
    res.json({
      badges: await rows(
        pool,
        "select * from private.marketplace_badges order by name",
      ),
    });
  });
  app.post("/api/v1/admin/badges", async (req, res) => {
    const actor = admin(req),
      v = z
        .object({
          name: z.string().trim().min(3).max(60),
          description: z.string().trim().min(10).max(500),
          audience: z.enum(["practitioner", "organiser", "all"]),
        })
        .strict()
        .parse(req.body);
    // Recognition badges must not masquerade as clinical or identity verification.
    ensure(
      !/verifi|insur|qualif|licen|certif|accredit|identity|kyc/i.test(v.name),
      400,
      "Verification is managed through credentials, not recognition badges.",
    );
    res.status(201).json(
      await transaction(async (db) => {
        ensure(
          !(await one(
            db,
            "select id from private.marketplace_badges where lower(name)=lower($1)",
            [v.name],
          )),
          409,
          "Badge name already exists",
        );
        const b = await one(
          db,
          "insert into private.marketplace_badges(name,description,audience) values($1,$2,$3) returning *",
          [v.name, v.description, v.audience],
        );
        await audit(db, actor.id, "badge.created", b.id, { name: v.name });
        return b;
      }),
    );
  });
  app.post("/api/v1/admin/badges/:id/status", async (req, res) => {
    const actor = admin(req),
      id = uuid.parse(req.params.id),
      v = z.object({ active: z.boolean(), reason }).strict().parse(req.body);
    await transaction(async (db) => {
      ensure(
        await one(
          db,
          "update private.marketplace_badges set active=$2 where id=$1 returning id",
          [id, v.active],
        ),
        404,
        "Badge not found",
      );
      await audit(db, actor.id, "badge.status_changed", id, v);
    });
    res.json({ updated: true });
  });
  app.post("/api/v1/admin/badges/:id/award", async (req, res) => {
    const actor = admin(req),
      id = uuid.parse(req.params.id),
      v = z.object({ user_id: uuid, reason }).strict().parse(req.body);
    res.json(
      await transaction(async (db) => {
        const badge = await one(
          db,
          "select * from private.marketplace_badges where id=$1 and active for update",
          [id],
        );
        ensure(badge, 404, "Active badge not found");
        const person = await one(
          db,
          "select id,is_practitioner,account_state,verification_status from public.profiles where id=$1 for share",
          [v.user_id],
        );
        const result = await awardRecognition(
          db,
          badge,
          person,
          actor.id,
          v.reason,
        );
        ensure(result.outcome !== "account_missing", 404, "User not found");
        ensure(
          result.outcome !== "account_unavailable",
          409,
          "Account is not active",
        );
        ensure(
          result.outcome !== "audience_mismatch",
          400,
          "Badge audience does not match this account",
        );
        ensure(
          result.outcome !== "already_awarded",
          409,
          "User already has this badge",
        );
        return { id: result.id };
      }),
    );
  });
  app.post("/api/v1/admin/badge-awards/:id/revoke", async (req, res) => {
    const actor = admin(req),
      id = uuid.parse(req.params.id),
      v = z.object({ reason }).strict().parse(req.body);
    await transaction(async (db) => {
      const current = await one(
        db,
        "select badge_id from private.badge_awards where id=$1",
        [id],
      );
      ensure(current, 404, "Award not found");
      await db.query(
        "select id from private.marketplace_badges where id=$1 for update",
        [current.badge_id],
      );
      const award = await one(
        db,
        "update private.badge_awards set revoked_at=now(),blocked_by_admin=true where id=$1 and revoked_at is null returning user_id",
        [id],
      );
      ensure(award, 409, "Award missing or already revoked");
      await audit(db, actor.id, "badge.revoked", id, v);
      await emit(db, "badge.revoked", "badge_award", id, actor.id, [
        award.user_id,
      ]);
    });
    res.json({ revoked: true });
  });
  app.get("/api/v1/me/badges", async (req, res) => {
    const actor = user(req);
    res.json(await recognitionBadges(pool, actor.id));
  });
}
