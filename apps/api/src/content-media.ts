import type { Express } from "express";
import { z } from "zod";
import { admin } from "./auth.ts";
import { uuid } from "./domain.ts";
import { pool, one, rows, transaction, ensure, type DB } from "./db.ts";
import { audit } from "./events.ts";
import { preparePhoto, photoHash } from "./profile-photos.ts";
import { contentFields } from "@pitchside/contracts/site-content";
export async function checkContentMedia(
  db: DB,
  values: Record<string, string>,
) {
  const ids = [
    ...new Set(
      Object.entries(values)
        .filter(
          ([k, v]) =>
            contentFields[k]?.kind === "image" && v.startsWith("media:"),
        )
        .map(([, v]) => v.slice(6)),
    ),
  ];
  if (!ids.length) return;
  const found = await rows(
    db,
    "select id from private.content_media where id=any($1::uuid[])",
    [ids],
  );
  ensure(
    found.length === ids.length,
    400,
    "One or more selected images no longer exist. Choose an image from the media library.",
  );
}
export function contentMediaRoutes(app: Express) {
  app.get("/api/v1/admin/content/media", async (req, res) => {
    admin(req);
    res.json(
      await rows(
        pool,
        "select id,label,created_at,octet_length(content) bytes from private.content_media order by created_at desc,id desc limit 100",
      ),
    );
  });
  app.post("/api/v1/admin/content/media", async (req, res) => {
    const actor = admin(req),
      v = z
        .object({
          label: z.string().trim().min(1).max(120),
          mime: z.enum(["image/jpeg", "image/png", "image/webp"]),
          content: z.string().min(4).max(5592408),
        })
        .strict()
        .parse(req.body);
    const photo = await preparePhoto(v.content, v.mime, "content");
    const item = await transaction(async (db) => {
      const saved = await one(
        db,
        "insert into private.content_media(label,content,content_hash,scanner_engine,actor_id) values($1,$2,$3,$4,$5) returning id,label,created_at",
        [v.label, photo.bytes, photo.hash, photo.engine, actor.id],
      );
      await audit(db, actor.id, "content.image_uploaded", saved.id, {
        label: v.label,
        bytes: photo.bytes.length,
      });
      return saved;
    });
    res.status(201).json(item);
  });
  app.get("/api/v1/admin/content/media/:id", async (req, res) => {
    admin(req);
    const item = await one(
      pool,
      "select content,content_hash from private.content_media where id=$1",
      [uuid.parse(req.params.id)],
    );
    ensure(item, 404, "Image not found");
    ensure(
      photoHash(item.content) === item.content_hash,
      503,
      "Image temporarily unavailable",
    );
    res.setHeader("Cache-Control", "private, no-store");
    res.type("jpeg").send(item.content);
  });
  app.get("/api/v1/content/media/:id", async (req, res) => {
    const id = uuid.parse(req.params.id);
    // An uploaded draft image is private until a published image field uses it.
    const item = await one(
      pool,
      "select m.content,m.content_hash from private.content_media m where m.id=$1 and (exists(select 1 from private.site_content s,jsonb_each_text(s.published) v where v.key=any($2::text[]) and v.value='media:'||m.id::text) or exists(select 1 from private.articles a where a.published->>'cover'='media:'||m.id::text))",
      [
        id,
        Object.keys(contentFields).filter(
          (k) => contentFields[k].kind === "image",
        ),
      ],
    );
    ensure(item, 404, "Image not found");
    ensure(
      photoHash(item.content) === item.content_hash,
      503,
      "Image temporarily unavailable",
    );
    res.setHeader("Cache-Control", "no-store");
    // Published imagery is shared by the website and Expo web preview on
    // different localhost ports. Private draft media keeps Helmet's same-origin policy.
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    res.type("jpeg").send(item.content);
  });
}
