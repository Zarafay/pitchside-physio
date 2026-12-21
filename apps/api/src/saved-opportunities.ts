import { z } from "zod";
import type { DB } from "./db.ts";
import { one, ensure } from "./db.ts";
import { getJob } from "./domain.ts";

/** Explicit state is retry-safe; undefined is the legacy atomic toggle. */
export async function saveOpportunity(
  db: DB,
  uid: string,
  id: string,
  desired?: boolean,
) {
  z.uuid().parse(id);
  await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
    `saved-job:${uid}:${id}`,
  ]);
  const existing = await one(
    db,
    "select 1 from public.saved_jobs where user_id=$1 and job_id=$2",
    [uid, id],
  );
  const saved = desired ?? !existing;
  if (saved) {
    const job = await getJob(db, id, true);
    // A bookmark does not grant access to draft, removed or unavailable work.
    ensure(
      !job.removed_at &&
        job.status === "open" &&
        new Date(
          job.cover_type === "fixture"
            ? job.starts_at
            : job.application_deadline,
        ).getTime() > Date.now(),
      404,
      "Opportunity is no longer available to save.",
    );
  }
  const profile = await one(
    db,
    "select account_state,verification_status from public.profiles where id=$1 for share",
    [uid],
  );
  ensure(
    profile?.account_state === "active" &&
      profile.verification_status !== "suspended",
    403,
    "Account access changed.",
  );
  if (saved)
    await db.query(
      "insert into public.saved_jobs(user_id,job_id) values($1,$2) on conflict(user_id,job_id) do nothing",
      [uid, id],
    );
  else
    await db.query(
      "delete from public.saved_jobs where user_id=$1 and job_id=$2",
      [uid, id],
    );
  return { saved };
}
