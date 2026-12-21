import { one, pool } from "../apps/api/src/db.ts";
import { rateLimitKey } from "../apps/api/src/rate-limit.ts";

export async function waitForSharedIPBudget(
  headroom = { api: 300, auth: 30, mfa: 30 },
) {
  // Functional suites share the retained local API. Let real budgets expire;
  // never delete buckets or relax runtime limits to make assertions pass.
  const keys = ["ip:api:v1", "ip:auth:v1", "ip:mfa:v1"].map((scope) =>
    rateLimitKey(process.env.RATE_LIMIT_SECRET!, scope, "127.0.0.1"),
  );
  const budget = await one(
    pool,
    `select greatest(0,ceil(extract(epoch from max(b.expires_at)-clock_timestamp())))::int as seconds
     from private.rate_limit_buckets b
     join unnest($1::text[],$2::int[]) as required(key_hash,max_used)
       on required.key_hash=b.key_hash
     where b.hits>required.max_used and b.expires_at>clock_timestamp()`,
    [keys, [300 - headroom.api, 30 - headroom.auth, 30 - headroom.mfa]],
  );
  const seconds = Number(budget?.seconds || 0);
  if (seconds > 0) {
    console.log(
      `Waiting ${Math.min(seconds + 1, 61)}s for the retained local API request budgets.`,
    );
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(seconds + 1, 61) * 1000),
    );
  }
}
