import { one, pool } from "../../apps/api/src/db.ts";
import { rateLimitKey } from "../../apps/api/src/rate-limit.ts";

/** Recheck database time in short steps: a desktop sleep/clock change must not
 * leave a test sleeping on an already-expired window. Never reset the budget. */
export async function waitForActorBudget(userId: string, scopes: string[]) {
  const keys = scopes.map((scope) =>
    rateLimitKey(process.env.RATE_LIMIT_SECRET!, scope, userId),
  );
  for (let attempt = 0; attempt < 120; attempt++) {
    const pending = await one(
      pool,
      `select 1 from private.rate_limit_buckets
       where key_hash=any($1::text[]) and hits>=6
       and expires_at>clock_timestamp() limit 1`,
      [keys],
    );
    if (!pending) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw Error("Actor request budget did not expire within the test wait");
}
