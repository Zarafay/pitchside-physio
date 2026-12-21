import { one, rows, transaction, type DB } from "../db.ts";
import { observeIncident } from "../operational-incidents.ts";
// Call while holding the source row lock. No provider IDs enter notices.
export async function observeBankPayoutHealth(
  db: DB,
  source: "scan" | "status",
  id: string,
  failing: boolean,
) {
  const n = await one(
    db,
    "select nextval('private.operational_observation_revision') revision",
  );
  return observeIncident(db, {
    kind: "ops.provider_outage",
    component: "bank_payout",
    sourceKey: `bank-payout:${source}:${id}`,
    revision: Number(n.revision),
    failing,
  });
}
export async function monitorBankPayoutChecks() {
  for (const source of ["scan", "status"] as const)
    await transaction(async (db) => {
      const table = source === "scan" ? "bank_payout_scans" : "bank_payouts";
      const attempts = source === "scan" ? "attempts" : "sync_attempts";
      const lease = source === "scan" ? "lease_until" : "sync_lease_until";
      const error = source === "scan" ? "error_code" : "sync_error";
      const held = await rows(
        db,
        `select b.id from private.${table} b where ${attempts}>=6 and (${lease} is null or ${lease}<=clock_timestamp())
         and not exists(select 1 from private.operational_incidents i where i.kind='ops.provider_outage' and i.source_key='bank-payout:'||$1||':'||b.id::text and i.status<>'recovered')
         order by b.id for update of b skip locked limit 25`,
        [source],
      );
      for (const row of held) {
        await db.query(
          `update private.${table} set ${error}=coalesce(${error},'unavailable') where id=$1`,
          [row.id],
        );
        await observeBankPayoutHealth(db, source, row.id, true);
      }
    });
}
