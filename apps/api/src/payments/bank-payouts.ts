import { randomUUID } from "node:crypto";
import { pool, one, transaction, ensure } from "../db.ts";
import { emit, admins, audit } from "../events.ts";
import { connectConfigured } from "./connect-provider.ts";
import { applyBankPayoutHints } from "./bank-payout-events.ts";
import { observeBankPayoutHealth } from "./bank-payout-health.ts";
import {
  bankPayoutSnapshot,
  StripeBankPayoutProvider,
  type BankPayoutProvider,
} from "./bank-payout-provider.ts";
export async function claimBankPayout(platformId: string, id?: string) {
  return transaction(async (db) => {
    const b = await one(
      db,
      `select b.*,a.platform_id,a.account_id from private.bank_payouts b join private.connect_accounts a on a.id=b.connect_id
      where a.platform_id=$1 and b.sync_attempts<6 and b.next_sync_at<=clock_timestamp()
      and (b.sync_lease_until is null or b.sync_lease_until<=clock_timestamp())
      and ($2::uuid is null or b.id=$2)
      order by b.next_sync_at,b.id for update of b skip locked limit 1`,
      [platformId, id ?? null],
    );
    if (!b) return null;
    const c = await one(
      db,
      "update private.bank_payouts set sync_token=$2,sync_lease_until=clock_timestamp()+interval '60 seconds',sync_attempts=sync_attempts+1 where id=$1 returning *",
      [b.id, randomUUID()],
    );
    return { ...b, ...c };
  });
}
export async function syncBankPayout(claim: any, provider: BankPayoutProvider) {
  let p: ReturnType<typeof bankPayoutSnapshot>;
  try {
    ensure(
      provider.platformId === claim.platform_id,
      409,
      "Provider platform mismatch.",
    );
    await provider.verifyPlatform();
    await provider.verifyAccount(claim.connect_id, claim.account_id);
    p = bankPayoutSnapshot(
      await provider.retrievePayout(claim.account_id, claim.provider_id),
      claim.provider_id,
    );
    if (claim.amount !== null)
      ensure(
        p.amount === claim.amount &&
          p.currency === claim.currency &&
          p.created === Number(claim.provider_created) &&
          p.method === claim.method &&
          p.type === claim.destination_type &&
          p.automatic === claim.automatic,
        409,
        "Payout immutable evidence mismatch.",
      );
  } catch (error: any) {
    await pool.query(
      `update private.bank_payouts set sync_error=case when generation=$4 then $3 else null end,sync_token=null,sync_lease_until=null,
      next_sync_at=case when generation=$4 then clock_timestamp()+least(3600,30*power(2,sync_attempts-1))*interval '1 second' else clock_timestamp() end
      where id=$1 and sync_token=$2 and sync_lease_until>clock_timestamp()`,
      [
        claim.id,
        claim.sync_token,
        error?.status === 409 || error?.name === "ZodError"
          ? "invalid_payout"
          : "unavailable",
        claim.generation,
      ],
    );
    return false;
  }
  return transaction(async (db) => {
    const a = await one(
      db,
      "select * from private.connect_accounts where id=$1 for update",
      [claim.connect_id],
    );
    const b = await one(
      db,
      "select *,sync_lease_until>clock_timestamp() leased from private.bank_payouts where id=$1 for update",
      [claim.id],
    );
    if (!b || b.sync_token !== claim.sync_token || !b.leased) return false;
    if (b.generation !== claim.generation) {
      await db.query(
        "update private.bank_payouts set sync_token=null,sync_lease_until=null,next_sync_at=clock_timestamp() where id=$1",
        [b.id],
      );
      return false;
    }
    ensure(
      a?.platform_id === claim.platform_id &&
        a?.account_id === claim.account_id,
      409,
      "Payout mapping changed.",
    );
    const changed =
      b.status !== p.status || Number(b.arrival_date) !== p.arrival_date;
    const revision = b.revision + (changed ? 1 : 0);
    await db.query(
      `update private.bank_payouts set amount=$2,currency=$3,provider_created=$4,status=$5,arrival_date=$6,method=$7,destination_type=$8,automatic=$9,revision=$10,
      synced_generation=generation,checked_at=clock_timestamp(),sync_token=null,sync_lease_until=null,sync_attempts=0,retry_count=0,sync_error=null,next_sync_at=clock_timestamp()+interval '6 hours' where id=$1`,
      [
        b.id,
        p.amount,
        p.currency,
        p.created,
        p.status,
        p.arrival_date,
        p.method,
        p.type,
        p.automatic,
        revision,
      ],
    );
    if (changed) {
      const t = await one(
        db,
        "insert into private.bank_payout_transitions(payout_id,revision,status,arrival_date) values($1,$2,$3,$4) returning id",
        [b.id, revision, p.status, p.arrival_date],
      );
      const noticeArgs: [string, string, null, string[], { revision: number }] =
        [
          "bank_payout_transition",
          t.id,
          null,
          [a.user_id, ...(p.status === "failed" ? await admins(db, "finance") : [])],
          { revision },
        ];
      if (b.status === p.status)
        await emit(db, "payout.updated", ...noticeArgs);
      else
        switch (p.status) {
          case "pending":
            await emit(db, "payout.pending", ...noticeArgs);
            break;
          case "in_transit":
            await emit(db, "payout.in_transit", ...noticeArgs);
            break;
          case "paid":
            await emit(db, "payout.paid", ...noticeArgs);
            break;
          case "failed":
            await emit(db, "payout.failed", ...noticeArgs);
            break;
          case "canceled":
            await emit(db, "payout.canceled", ...noticeArgs);
            break;
        }
      await audit(db, null, "bank_payout.observed", b.id, {
        status: p.status,
        revision,
      });
    }
    await observeBankPayoutHealth(db, "status", b.id, false);
    return true;
  });
}
export async function processBankPayouts(provider?: BankPayoutProvider) {
  if (!provider && !connectConfigured()) return;
  provider ??= new StripeBankPayoutProvider();
  await applyBankPayoutHints(provider.platformId);
  const claim = await claimBankPayout(provider.platformId);
  if (claim) await syncBankPayout(claim, provider);
}
// Safe account-level summaries. These rows do not claim a booking-to-payout allocation.
export const bankPayoutProjection = `b.id,b.amount,b.currency,b.status,b.arrival_date,b.method,b.destination_type,b.automatic,b.created_at,b.checked_at,b.revision,b.generation,b.sync_error,b.sync_attempts,b.retry_count,
  b.synced_generation=b.generation and b.sync_error is null and b.checked_at>clock_timestamp()-interval '1 day' current`;
