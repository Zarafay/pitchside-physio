import { createHash } from "node:crypto";
import { ensure, one, rows, transaction, type DB } from "../db.ts";
export const bankPayoutProviderEvents = new Set([
  "payout.created",
  "payout.updated",
  "payout.paid",
  "payout.failed",
  "payout.canceled",
  "payout.reconciliation_completed",
]);
async function applyHint(db: DB, e: any) {
  const a = await one(
    db,
    "select id from private.connect_accounts where platform_id=$1 and account_id=$2 for update",
    [e.platform_id, e.account_id],
  );
  if (!a) return false;
  await db.query(
    "insert into private.bank_payouts(connect_id,provider_id) values($1,$2) on conflict(connect_id,provider_id) do nothing",
    [a.id, e.payout_id],
  );
  await db.query(
    "update private.bank_payouts set generation=generation+1,sync_attempts=0,sync_error=null,next_sync_at=clock_timestamp() where connect_id=$1 and provider_id=$2",
    [a.id, e.payout_id],
  );
  await db.query(
    "update private.bank_payout_events set applied_at=clock_timestamp() where id=$1",
    [e.id],
  );
  return true;
}
/** Called only after the Connect envelope's signature/platform/account validation. */
export async function storeBankPayoutHint(e: any, platformId: string) {
  const o = e.data?.object;
  ensure(
    bankPayoutProviderEvents.has(e.type) &&
      o?.object === "payout" &&
      /^po_[A-Za-z0-9_]{1,120}$/.test(o.id ?? "") &&
      o.livemode === false,
    400,
    "Invalid connected payout event.",
  );
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([platformId, e.account, e.type, e.created, o.id]))
    .digest("hex");
  return transaction(async (db) => {
    const inserted = await one(
      db,
      "insert into private.bank_payout_events(id,platform_id,account_id,payout_id,event_type,event_created,fingerprint) values($1,$2,$3,$4,$5,$6,$7) on conflict(id) do nothing returning *",
      [e.id, platformId, e.account, o.id, e.type, e.created, fingerprint],
    );
    const saved = await one(
      db,
      "select fingerprint from private.bank_payout_events where id=$1",
      [e.id],
    );
    ensure(
      saved?.fingerprint === fingerprint,
      409,
      "Payout event conflicts with its receipt.",
    );
    if (inserted) await applyHint(db, inserted);
    return { received: true };
  });
}
export async function applyBankPayoutHints(platformId: string) {
  return transaction(async (db) => {
    const pending = await rows(
      db,
      `select e.* from private.bank_payout_events e where e.applied_at is null and e.platform_id=$1
      and exists(select 1 from private.connect_accounts a where a.platform_id=e.platform_id and a.account_id=e.account_id)
      order by e.received_at,e.id for update of e skip locked limit 25`,
      [platformId],
    );
    for (const e of pending) await applyHint(db, e);
    return pending.length;
  });
}
