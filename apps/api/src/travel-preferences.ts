import type { Express } from "express";
import { z } from "zod";
import { user } from "./auth.ts";
import { pool, one, transaction, ensure, type DB } from "./db.ts";
import { audit, emit } from "./events.ts";
const input = z
  .object({
    expected_user_id: z.uuid(),
    expected_revision: z.number().int().min(0),
    latitude: z.number().min(-90).max(90).nullable(),
    longitude: z.number().min(-180).max(180).nullable(),
    radius_km: z.number().int().min(1).max(500).nullable(),
  })
  .strict()
  .refine(
    (v) =>
      [v.latitude, v.longitude, v.radius_km].every((x) => x === null) ||
      [v.latitude, v.longitude, v.radius_km].every((x) => x !== null),
    "Choose a base point and radius together, or clear both.",
  );
export async function travelPreferences(db: DB, id: string) {
  return (
    (await one(
      db,
      "select user_id,latitude,longitude,radius_km,revision,updated_at from private.practitioner_travel_preferences where user_id=$1",
      [id],
    )) ?? {
      user_id: id,
      latitude: null,
      longitude: null,
      radius_km: null,
      revision: 0,
      updated_at: null,
    }
  );
}
export async function saveTravelPreferences(db: DB, id: string, body: unknown) {
  const v = input.parse(body);
  ensure(
    v.expected_user_id === id,
    409,
    "Your account changed. Reopen your travel preferences.",
  );
  const p = await one(
    db,
    "select account_state,is_practitioner,verification_status from public.profiles where id=$1 for update",
    [id],
  );
  ensure(
    p?.account_state === "active" &&
      p.is_practitioner &&
      p.verification_status !== "suspended",
    403,
    "An active practitioner account is required.",
  );
  const current = await travelPreferences(db, id);
  ensure(
    current.revision === v.expected_revision,
    409,
    "Travel preferences changed elsewhere. Reload before saving.",
  );
  if (
    ["latitude", "longitude", "radius_km"].every(
      (k) => current[k] === v[k as keyof typeof v],
    )
  )
    return { ...current, unchanged: true };
  const result = await one(
    db,
    `insert into private.practitioner_travel_preferences(user_id,latitude,longitude,radius_km) values($1,$2,$3,$4)
    on conflict(user_id) do update set latitude=excluded.latitude,longitude=excluded.longitude,radius_km=excluded.radius_km,revision=practitioner_travel_preferences.revision+1,updated_at=clock_timestamp()
    returning user_id,latitude,longitude,radius_km,revision,updated_at`,
    [id, v.latitude, v.longitude, v.radius_km],
  );
  await audit(db, id, "profile.updated", id, {
    fields: ["travel_preferences"],
  });
  await emit(db, "profile.updated", "profile", id, id, [id]);
  return result;
}
export function travelPreferenceRoutes(app: Express) {
  app.get("/api/v1/me/travel-preferences", async (req, res) => {
    const u = user(req);
    ensure(u.is_practitioner, 403, "A practitioner account is required.");
    res.json(await travelPreferences(pool, u.id));
  });
  app.patch("/api/v1/me/travel-preferences", async (req, res) => {
    const u = user(req);
    res.json(
      await transaction((db) => saveTravelPreferences(db, u.id, req.body)),
    );
  });
}
