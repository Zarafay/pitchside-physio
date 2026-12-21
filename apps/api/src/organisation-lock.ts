import type { DB } from "./db.ts";

// Membership changes and commitments made on an organisation's behalf share
// one transaction-scoped lock. Always acquire it before job/member row locks.
export async function lockOrganisation(db: DB, id: string | null | undefined) {
  if (id)
    await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
      `organisation:${id}`,
    ]);
}
