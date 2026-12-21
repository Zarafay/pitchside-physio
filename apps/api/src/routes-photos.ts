import type { Express } from "express";
import { z } from "zod";
import { user } from "./auth.ts";
import { pool, one, transaction, ensure } from "./db.ts";
import { booking, getJob, manages, uuid } from "./domain.ts";
import { audit, emit } from "./events.ts";
import { preparePhoto, readPhoto, savePhoto } from "./profile-photos.ts";

export function photoRoutes(app: Express) {
  app.get("/api/v1/me/photo", async (req, res) =>
    res.json(await readPhoto(pool, user(req).id)),
  );
  app.post("/api/v1/me/photo", async (req, res) => {
    const u = user(req);
    const v = z
      .object({
        content: z.string().min(1).max(5592408),
        mime: z.enum(["image/jpeg", "image/png", "image/webp"]),
      })
      .strict()
      .parse(req.body);
    const photo = await preparePhoto(v.content, v.mime);
    const result = await transaction((db) => savePhoto(db, u.id, photo));
    res.json(result);
  });
  app.post("/api/v1/me/photo/remove", async (req, res) => {
    const u = user(req);
    await transaction(async (db) => {
      await db.query("select id from public.profiles where id=$1 for update", [
        u.id,
      ]);
      const gone = await db.query(
        "delete from private.profile_photos where user_id=$1 returning user_id",
        [u.id],
      );
      if (!gone.rowCount) return;
      await audit(db, u.id, "profile.photo_removed", u.id, {});
      await emit(db, "profile.photo_removed", "profile", u.id, u.id, [u.id]);
    });
    res.json({ ok: true });
  });
  app.get("/api/v1/bookings/:id/practitioner-photo", async (req, res) => {
    const b = await booking(pool, uuid.parse(req.params.id), user(req));
    ensure(
      b.identity_revealed_at,
      403,
      "Practitioner photos unlock after confirmed payment.",
    );
    res.json(await readPhoto(pool, b.practitioner_id));
  });
  app.get(
    "/api/v1/jobs/:id/applications/:application/photo",
    async (req, res) => {
      const u = user(req),
        j = await getJob(pool, uuid.parse(req.params.id));
      ensure(
        j.cover_type !== "fixture" &&
          !j.removed_at &&
          (await manages(pool, u, j)),
        403,
        "Only this advertiser can review applicant photos.",
      );
      const a = await one(
        pool,
        "select practitioner_id from public.applications where id=$1 and job_id=$2",
        [uuid.parse(req.params.application), j.id],
      );
      ensure(a, 404, "Application not found.");
      res.json(await readPhoto(pool, a.practitioner_id));
    },
  );
}
