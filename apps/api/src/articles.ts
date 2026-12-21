import { recordEditorialChange } from "./editorial-notifications.ts";
import type { Express } from "express";
import { z } from "zod";
import { admin } from "./auth.ts";
import { pool, one, rows, transaction, ensure } from "./db.ts";
import { audit } from "./events.ts";
import { auditStaffRead } from "./staff-read-audit.ts";
import { requireCurrentAdministrator } from "./account-status.ts";
const text = (max: number) => z.string().trim().min(1).max(max);
const slug = text(100)
  .min(3)
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/);
const image = z
  .string()
  .max(2000)
  .refine(
    (v) =>
      !v ||
      /^media:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
        v,
      ) ||
      /^https:\/\/res\.cloudinary\.com\/[\w/-]+(?:\.[\w]+)?(?:\?[^\s]*)?$/.test(
        v,
      ),
    "Choose a media library image or Cloudinary HTTPS image URL",
  );
const document = z
  .object({
    title: text(160),
    summary: text(600),
    category: text(60),
    cover: image,
    cover_alt: z.string().trim().max(240),
    sections: z
      .array(z.object({ heading: text(160), body: text(12000) }).strict())
      .min(1)
      .max(30),
  })
  .strict()
  .refine(
    (d) => !d.cover || !!d.cover_alt,
    "Add a description for the cover image",
  )
  .refine(
    (d) => JSON.stringify(d).length <= 100000,
    "Article exceeds 100,000 characters",
  );
const change = z.object({
  revision: z.number().int().nonnegative(),
  reason: text(2000).min(10),
});
const query = z.object({
  page: z.coerce.number().int().min(1).max(10000).default(1),
  q: z.string().trim().max(120).default(""),
});
const card =
  "id,slug,published_at,published_revision,published->>'title' title,published->>'summary' summary,published->>'category' category,published->>'cover' cover,published->>'cover_alt' cover_alt";
export function articleRoutes(app: Express) {
  for (const staff of [false, true])
    app.get(
      staff ? "/api/v1/admin/articles" : "/api/v1/articles",
      async (req, res) => {
        const actor = staff ? admin(req) : null;
        const q = (
          staff
            ? query.extend({
                status: z.enum(["all", "draft", "published"]).default("all"),
              })
            : query
        )
          .strict()
          .parse(req.query);
        const status = "status" in q ? q.status : "published";
        const result = await transaction(async (db) => {
          await db.query(
            "set transaction isolation level repeatable read, read only",
          );
          const source = `from private.articles where ($1='all' or ($1='published' and published is not null) or ($1='draft' and published is null)) and ($2='' or strpos(lower(${staff ? "draft" : "published"}->>'title'),lower($2))>0 or strpos(lower(${staff ? "draft" : "published"}->>'category'),lower($2))>0)`;
          const args = [status, q.q];
          const total = (
            await one(db, `select count(*)::int n ${source}`, args)
          ).n;
          const page = Math.min(q.page, Math.max(1, Math.ceil(total / 12)));
          const items = await rows(
            db,
            `select ${staff ? "id,slug,revision,draft->>'title' title,draft->>'category' category,published is not null is_published,published_revision,updated_at" : card} ${source} order by ${staff ? "updated_at" : "published_at"} desc,id limit 12 offset $3`,
            [...args, (page - 1) * 12],
          );
          return { items, total, page, page_size: 12 };
        });
        if (actor)
          await auditStaffRead(
            actor,
            req.authSessionId,
            "admin_articles",
            null,
            "admin",
          );
        res.setHeader("Cache-Control", "no-store");
        res.json(result);
      },
    );
  app.get("/api/v1/articles/:slug", async (req, res) => {
    const value = slug.parse(req.params.slug);
    const article = await one(
      pool,
      "select slug,published document,published_at,published_revision revision from private.articles where slug=$1 and published is not null",
      [value],
    );
    ensure(article, 404, "Article not available");
    res.setHeader("Cache-Control", "no-store");
    res.json(article);
  });
  app.get("/api/v1/admin/articles/:id", async (req, res) => {
    const actor = admin(req),
      id = z.uuid().parse(req.params.id);
    const article = await one(
      pool,
      "select * from private.articles where id=$1",
      [id],
    );
    ensure(article, 404, "Article not found");
    await auditStaffRead(
      actor,
      req.authSessionId,
      "admin_articles",
      id,
      "admin",
    );
    res.setHeader("Cache-Control", "no-store");
    res.json(article);
  });
  app.get("/api/v1/admin/articles/:id/history", async (req, res) => {
    const actor = admin(req),
      id = z.uuid().parse(req.params.id),
      page = query.pick({ page: true }).strict().parse(req.query).page;
    const result = await transaction(async (db) => {
      await db.query(
        "set transaction isolation level repeatable read, read only",
      );
      ensure(
        await one(db, "select id from private.articles where id=$1", [id]),
        404,
        "Article not found",
      );
      const total = (
        await one(
          db,
          "select count(*)::int n from private.article_history where article_id=$1",
          [id],
        )
      ).n;
      const current = Math.min(page, Math.max(1, Math.ceil(total / 20)));
      return {
        items: await rows(
          db,
          "select h.id,h.revision,h.action,h.reason,h.created_at,p.full_name actor_name from private.article_history h left join public.profiles p on p.id=h.actor_id where article_id=$1 order by revision desc limit 20 offset $2",
          [id, (current - 1) * 20],
        ),
        total,
        page: current,
        page_size: 20,
      };
    });
    await auditStaffRead(
      actor,
      req.authSessionId,
      "admin_articles",
      id,
      "admin",
    );
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  });
  app.get("/api/v1/admin/articles/:id/history/:history", async (req, res) => {
    const actor = admin(req),
      id = z.uuid().parse(req.params.id),
      history = z.uuid().parse(req.params.history);
    const r = await one(
      pool,
      "select id,revision,action,document,reason,created_at from private.article_history where article_id=$1 and id=$2",
      [id, history],
    );
    ensure(r, 404, "Article revision not found");
    await auditStaffRead(
      actor,
      req.authSessionId,
      "admin_articles",
      id,
      "admin",
    );
    res.setHeader("Cache-Control", "no-store");
    res.json(r);
  });
  for (const action of ["draft", "publish", "unpublish", "restore"] as const)
    app.post(`/api/v1/admin/articles/:id/${action}`, async (req, res) => {
      const actor = admin(req),
        id = z.uuid().parse(req.params.id);
      const v = (
        action === "draft"
          ? change.extend({ slug, document })
          : action === "restore"
            ? change.extend({ history_id: z.uuid() })
            : change
      )
        .strict()
        .parse(req.body);
      const result = await transaction(async (db) => {
        if ("document" in v && "slug" in v) {
          await db.query(
            "insert into private.articles(id,slug,draft) values($1,$2,$3) on conflict do nothing",
            [id, v.slug, v.document],
          );
        }
        const current = await one(
          db,
          "select * from private.articles where id=$1 for update",
          [id],
        );
        ensure(
          current,
          action === "draft" ? 409 : 404,
          action === "draft"
            ? "This article URL is already in use. Choose another."
            : "Article not found",
        );
        await requireCurrentAdministrator(db, actor.id, req.authSessionId);
        ensure(
          current.revision === v.revision,
          409,
          "Article changed in another session. Reload before continuing.",
        );
        if ("slug" in v)
          ensure(
            current.slug === v.slug,
            409,
            "Article URL is fixed after creation to preserve existing links.",
          );
        if (action === "unpublish")
          ensure(current.published, 409, "Article is already unpublished.");
        let doc = current.draft;
        if ("document" in v) doc = v.document;
        if ("history_id" in v) {
          const old = await one(
            db,
            "select document from private.article_history where article_id=$1 and id=$2",
            [id, v.history_id],
          );
          ensure(old, 404, "Article revision not found");
          doc = document.parse(old.document);
        }
        if (action !== "unpublish" && doc.cover.startsWith("media:"))
          ensure(
            await one(db, "select id from private.content_media where id=$1", [
              doc.cover.slice(6),
            ]),
            400,
            "Cover image no longer exists. Choose another image.",
          );
        const next = await one(
          db,
          `update private.articles set revision=revision+1,draft=$2,published=case when $3='publish' then $2::jsonb when $3='unpublish' then null else published end,published_revision=case when $3='publish' then revision+1 when $3='unpublish' then null else published_revision end,published_at=case when $3='publish' then now() when $3='unpublish' then null else published_at end,updated_at=now() where id=$1 returning *`,
          [id, doc, action],
        );
        const h = await one(
          db,
          "insert into private.article_history(article_id,revision,action,document,reason,actor_id) values($1,$2,$3,$4,$5,$6) returning id",
          [id, next.revision, action, doc, v.reason, actor.id],
        );
        await audit(db, actor.id, `article.${action}`, id, {
          revision: next.revision,
          history_id: h.id,
          reason: v.reason,
        });
        await recordEditorialChange(
          db,
          "article",
          id,
          next.revision,
          action,
          actor.id,
          h.id,
        );
        return next;
      });
      res.setHeader("Cache-Control", "no-store");
      res.json(result);
    });
}
