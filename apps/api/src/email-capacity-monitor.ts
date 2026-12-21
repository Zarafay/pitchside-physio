import { one, rows, pool, transaction, type DB } from "./db.ts";
import { observeIncident, remindIncident } from "./operational-incidents.ts";

export const emailCapacityQueueSQL = `select d.*,created_at queue_time,
 concat(id,' ',region,' ',availability,' ',observer_state) search_text
 from private.email_capacity_diagnostics() d`;

/** Internal monitor; policy lock serializes the observation with configuration,
 * quota refresh and admission. No browser request can assert health. */
export async function observeEmailCapacity(db: DB, id: string) {
  const d = await one(
    db,
    "select * from private.email_capacity_diagnostics($1,true)",
    [id],
  );
  // A deliberately disabled policy is not a healthy observation. Preserve any
  // prior incident until fresh, enabled conditions justify recovery.
  if (!d?.monitoring_enabled || !d.enabled) return [];
  const ids: string[] = [];
  for (const [kind, suffix] of [
    ["ops.email_blocked", "availability"],
    ["ops.queue_lag", "observer"],
  ] as const) {
    const sourceKey = `email-capacity:${id}:${suffix}`;
    const previous = await one(
      db,
      "select * from private.operational_incidents where kind=$1 and source_key=$2",
      [kind, sourceKey],
    );
    const ready = ["available", "rate_limited"].includes(d.availability);
    const workerMissing = ["missing", "expired", "overdue"].includes(
      d.observer_state,
    );
    // Initial configuration gets one observer grace window. Repeated failed
    // checks, expired data and missing expected workers alert without a send.
    const initialGrace =
      d.availability === "awaiting_observation" &&
      !d.last_failure_at &&
      ["awaiting", "checking"].includes(d.observer_state);
    const failing =
      suffix === "availability" ? !ready && !initialGrace : workerMissing;
    if (suffix === "availability" && initialGrace) continue;
    // A process start or idle heartbeat cannot recover an overdue observer.
    if (
      suffix === "observer" &&
      !failing &&
      previous?.status !== "recovered" &&
      previous &&
      (!d.last_success_at ||
        ![
          "available",
          "rate_limited",
          "daily_exhausted",
          "rate_unavailable",
        ].includes(d.availability) ||
        d.error_code ||
        new Date(d.last_success_at) <= new Date(previous.opened_at))
    )
      continue;
    const rev = await one(
      db,
      "select nextval('private.operational_observation_revision') n",
    );
    const result = await observeIncident(db, {
      kind,
      component: "email_capacity",
      sourceKey,
      revision: Number(rev.n),
      failing,
    });
    if (result) {
      await remindIncident(db, result.id);
      ids.push(result.id);
    }
  }
  return ids;
}
export async function monitorEmailCapacity(id?: string) {
  const targets = id
    ? [{ id }]
    : await rows(
        pool,
        "select id from private.email_capacity_monitor_targets()",
      );
  let incidents = 0,
    failed = 0;
  for (const target of targets) {
    try {
      const ids = await transaction(async (db) => {
        await db.query("set local lock_timeout='1s'");
        await db.query("set local statement_timeout='3s'");
        return observeEmailCapacity(db, target.id);
      });
      incidents += ids.length;
    } catch {
      failed++;
    }
  }
  if (failed) throw Error("Email capacity monitoring incomplete");
  return { checked: targets.length, incidents };
}
