import { recordEditorialChange } from "./editorial-notifications.ts";
import type { Express } from "express";
import { z } from "zod";
import { admin } from "./auth.ts";
import { pool, one, rows, transaction, ensure } from "./db.ts";
import { audit } from "./events.ts";
import { auditStaffRead } from "./staff-read-audit.ts";
import {
  policyPageSlugs,
  policyDefaults,
} from "@pitchside/contracts/policy-pages";
const slugSchema = z.enum(policyPageSlugs);
const text = (max: number) => z.string().trim().min(1).max(max);
const document = z
  .object({
    title: text(160),
    introduction: text(1200),
    sections: z
      .array(z.object({ heading: text(160), body: text(12000) }).strict())
      .min(1)
      .max(30),
  })
  .strict()
  .refine(
    (d) => JSON.stringify(d).length <= 100000,
    "Page exceeds 100,000 characters",
  );
const change = z.object({
  revision: z.number().int().nonnegative(),
  reason: text(2000).min(10),
});
export function policyPageRoutes(app: Express) {
  app.get("/api/v1/policy-pages/:slug", async (req, res) => {
    const slug = slugSchema.parse(req.params.slug);
    const row = await one(
      pool,
      "select published,published_revision,published_at from private.policy_pages where slug=$1",
      [slug],
    );
    res.setHeader("Cache-Control", "no-store");
    res.json({
      slug,
      document: row?.published ?? policyDefaults[slug],
      revision: row?.published_revision ?? 0,
      published_at: row?.published_at ?? null,
    });
  });
  app.get("/api/v1/admin/policy-pages/:slug", async (req, res) => {
    const actor = admin(req),
      slug = slugSchema.parse(req.params.slug);
    const row = await one(
      pool,
      "select * from private.policy_pages where slug=$1",
      [slug],
    );
    await auditStaffRead(
      actor,
      req.authSessionId,
      "admin_policy_pages",
      null,
      "admin",
    );
    res.setHeader("Cache-Control", "no-store");
    res.json(
      row ?? {
        slug,
        revision: 0,
        draft: policyDefaults[slug],
        published: null,
        published_at: null,
        published_revision: null,
      },
    );
  });
  app.get("/api/v1/admin/policy-pages/:slug/history", async (req, res) => {
    const actor = admin(req),
      slug = slugSchema.parse(req.params.slug);
    const page = z.coerce
      .number()
      .int()
      .min(1)
      .max(10000)
      .parse(req.query.page ?? 1);
    const result = await transaction(async (db) => {
      await db.query(
        "set transaction isolation level repeatable read, read only",
      );
      const total = (
        await one(
          db,
          "select count(*)::int n from private.policy_page_history where slug=$1",
          [slug],
        )
      ).n;
      const current = Math.min(page, Math.max(1, Math.ceil(total / 20)));
      const items = await rows(
        db,
        "select h.id,h.revision,h.action,h.reason,h.created_at,p.full_name actor_name from private.policy_page_history h left join public.profiles p on p.id=h.actor_id where h.slug=$1 order by h.revision desc limit 20 offset $2",
        [slug, (current - 1) * 20],
      );
      return { items, total, page: current, page_size: 20 };
    });
    await auditStaffRead(
      actor,
      req.authSessionId,
      "admin_policy_pages",
      null,
      "admin",
    );
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  });
  app.get("/api/v1/admin/policy-pages/:slug/history/:id", async (req, res) => {
    const actor = admin(req),
      slug = slugSchema.parse(req.params.slug),
      id = z.uuid().parse(req.params.id);
    const row = await one(
      pool,
      "select id,revision,action,document,reason,created_at from private.policy_page_history where id=$1 and slug=$2",
      [id, slug],
    );
    ensure(row, 404, "Page revision not found");
    await auditStaffRead(
      actor,
      req.authSessionId,
      "admin_policy_pages",
      id,
      "admin",
    );
    res.setHeader("Cache-Control", "no-store");
    res.json(row);
  });
  for (const action of ["draft", "publish", "restore"] as const)
    app.post(`/api/v1/admin/policy-pages/:slug/${action}`, async (req, res) => {
      const actor = admin(req),
        slug = slugSchema.parse(req.params.slug);
      const value =
        action === "restore"
          ? change.extend({ history_id: z.uuid() }).strict().parse(req.body)
          : change.extend({ document }).strict().parse(req.body);
      const result = await transaction(async (db) => {
        await db.query(
          "insert into private.policy_pages(slug,draft) values($1,$2) on conflict do nothing",
          [slug, policyDefaults[slug]],
        );
        const current = await one(
          db,
          "select * from private.policy_pages where slug=$1 for update",
          [slug],
        );
        const person = await one(
          db,
          "select is_admin,account_state,verification_status from public.profiles where id=$1 for share",
          [actor.id],
        );
        const session = await one(
          db,
          "select * from private.active_auth_session($1,$2)",
          [req.authSessionId, actor.id],
        );
        ensure(
          person?.is_admin &&
            person.account_state === "active" &&
            person.verification_status !== "suspended" &&
            session?.aal === "aal2" &&
            session.factor_status === "verified",
          403,
          "Current administrator verification required.",
        );
        ensure(
          current.revision === value.revision,
          409,
          "Page changed in another session. Reload before saving.",
        );
        let doc;
        if ("history_id" in value) {
          const old = await one(
            db,
            "select document from private.policy_page_history where id=$1 and slug=$2",
            [value.history_id, slug],
          );
          ensure(old, 404, "Page revision not found");
          doc = document.parse(old.document);
        } else doc = value.document;
        const next = await one(
          db,
          "update private.policy_pages set revision=revision+1,draft=$2,published=case when $3 then $2 else published end,published_revision=case when $3 then revision+1 else published_revision end,published_at=case when $3 then now() else published_at end,updated_at=now() where slug=$1 returning *",
          [slug, doc, action === "publish"],
        );
        const history = await one(
          db,
          "insert into private.policy_page_history(slug,revision,action,document,reason,actor_id) values($1,$2,$3,$4,$5,$6) returning id",
          [slug, next.revision, action, doc, value.reason, actor.id],
        );
        await audit(db, actor.id, `policy_page.${action}`, history.id, {
          slug,
          revision: next.revision,
          reason: value.reason,
        });
        await recordEditorialChange(
          db,
          "policy",
          slug,
          next.revision,
          action,
          actor.id,
          history.id,
        );
        return next;
      });
      res.setHeader("Cache-Control", "no-store");
      res.json(result);
    });
}
