import { z } from "zod";
import { ensure, one, type DB } from "./db.ts";
import { audit, emit } from "./events.ts";

const choices = (limit: number) =>
  z
    .array(z.string().trim().min(1).max(60))
    .max(limit)
    .transform((values) => [...new Set(values)].sort());
const input = z.object({
  expected_user_id: z.string().uuid().optional(),
  expected_revision: z.number().int().positive().optional(),
  full_name: z.string().trim().min(2).max(100),
  county: z.string().trim().min(2).max(60),
  bio: z.string().max(2000),
  experience_years: z.number().int().min(0).max(70),
  sports: choices(20),
  preferred_counties: choices(32),
  minimum_fee: z.number().int().min(0).max(10000000).optional(),
});
const fields = [
  "full_name",
  "county",
  "bio",
  "experience_years",
  "sports",
  "preferred_counties",
  "minimum_fee",
] as const;
export async function saveProfile(db: DB, subject: string, body: unknown) {
  const v = input.parse(body);
  ensure(
    !v.expected_user_id || v.expected_user_id === subject,
    409,
    "Your account changed. Reopen your profile before saving.",
  );
  const current = await one(
    db,
    "select * from public.profiles where id=$1 for update",
    [subject],
  );
  ensure(
    current?.account_state === "active" &&
      current.verification_status !== "suspended",
    403,
    "This account cannot edit its profile.",
  );
  ensure(
    v.expected_revision === undefined ||
      v.expected_revision === current.profile_revision,
    409,
    "Your profile changed elsewhere. Reload the latest profile before saving.",
  );
  // Older clients may echo a stale GET /me object even though they have no fee
  // control. Only revision-aware editors can change this newly editable field.
  const next = {
    ...v,
    minimum_fee:
      v.expected_revision === undefined
        ? current.minimum_fee
        : (v.minimum_fee ?? current.minimum_fee),
  };
  const changed = fields.filter(
    (k) =>
      JSON.stringify(next[k]) !==
      JSON.stringify(
        Array.isArray(current[k]) ? [...current[k]].sort() : current[k],
      ),
  );
  if (!changed.length)
    return {
      ok: true,
      unchanged: true,
      profile_revision: current.profile_revision,
    };
  const saved = await one(
    db,
    `update public.profiles set full_name=$2,county=$3,bio=$4,experience_years=$5,sports=$6,preferred_counties=$7,minimum_fee=$8,profile_revision=profile_revision+1 where id=$1 returning profile_revision`,
    [subject, ...fields.map((k) => next[k])],
  );
  await audit(db, subject, "profile.updated", subject, { fields: changed });
  await emit(db, "profile.updated", "profile", subject, subject, [subject]);
  return { ok: true, ...saved };
}
