import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { one, rows, transaction, ensure } from "../db.ts";
import { audit } from "../events.ts";
import { connectConfigured } from "./connect-provider.ts";
import {
  StripeBankPayoutProvider,
  type BankPayoutDiscoveryProvider,
} from "./bank-payout-provider.ts";
import { observeBankPayoutHealth } from "./bank-payout-health.ts";
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const identity = z.object({
  id: z.string().regex(/^po_[A-Za-z0-9_]{1,120}$/),
  object: z.literal("payout"),
  livemode: z.literal(false),
  created: z.number().int().nonnegative().max(253402300799),
});
const pageShape = z.object({
  object: z.literal("list"),
  has_more: z.boolean(),
  data: z.array(identity).max(50),
});

export async function claimBankPayoutScan(platformId: string, id?: string) {
  return transaction(async (db) => {
    // Account mappings are immutable. Seed a bounded batch, including empty accounts.
    await db.query(
      `insert into private.bank_payout_scans(connect_id)
      select a.id from private.connect_accounts a where a.platform_id=$1 and a.account_id is not null
      and not exists(select 1 from private.bank_payout_scans s where s.connect_id=a.id)
      order by a.created_at,a.id limit 25 on conflict(connect_id) do nothing`,
      [platformId],
    );
    const s = await one(
      db,
      `select s.*,a.account_id,a.platform_id from private.bank_payout_scans s
      join private.connect_accounts a on a.id=s.connect_id
      where a.platform_id=$1 and s.attempts<6 and s.next_attempt_at<=clock_timestamp()
      and (s.lease_until is null or s.lease_until<=clock_timestamp()) and ($2::uuid is null or s.id=$2)
      order by s.next_attempt_at,s.id for update of s skip locked limit 1`,
      [platformId, id ?? null],
    );
    if (!s) return null;
    const claimed = await one(
      db,
      `update private.bank_payout_scans set
      cutoff=case when in_progress then cutoff else greatest(0,floor(extract(epoch from clock_timestamp()))::bigint-120) end,
      cycle=cycle+case when in_progress then 0 else 1 end,
      pages=case when in_progress then pages else 0 end,
      discovered=case when in_progress then discovered else 0 end,
      cursor=case when in_progress then cursor else null end,cursor_created=case when in_progress then cursor_created else null end,
      in_progress=true,attempts=attempts+1,revision=revision+1,claim_token=$2,lease_until=clock_timestamp()+interval '60 seconds'
      where id=$1 returning *`,
      [s.id, randomUUID()],
    );
    return { ...s, ...claimed };
  });
}

export async function scanBankPayoutPage(
  claim: any,
  provider: BankPayoutDiscoveryProvider,
) {
  try {
    ensure(
      provider.platformId === claim.platform_id,
      409,
      "Payout discovery platform mismatch.",
    );
    ensure(claim.pages < 10000, 409, "Payout discovery page limit.");
    await provider.verifyPlatform();
    await provider.verifyAccount(claim.connect_id, claim.account_id);
    const page = pageShape.parse(
      await provider.listPayouts(claim.account_id, {
        cutoff: Number(claim.cutoff),
        cursor: claim.cursor,
      }),
    );
    ensure(
      !page.has_more || page.data.length > 0,
      409,
      "Empty continuation page.",
    );
    const ids = page.data.map((x) => x.id),
      last = page.data.at(-1);
    ensure(
      new Set(ids).size === ids.length && !ids.includes(claim.cursor),
      409,
      "Repeated payout identity.",
    );
    let upper =
      claim.cursor_created == null
        ? Number(claim.cutoff)
        : Number(claim.cursor_created);
    for (const p of page.data) {
      ensure(p.created <= upper, 409, "Payout page order changed.");
      upper = p.created;
    }
    return await transaction(async (db) => {
      const a = await one(
        db,
        "select * from private.connect_accounts where id=$1 for update",
        [claim.connect_id],
      );
      const s = await one(
        db,
        "select *,lease_until>clock_timestamp() leased from private.bank_payout_scans where id=$1 for update",
        [claim.id],
      );
      if (!s || s.claim_token !== claim.claim_token || !s.leased) return false;
      ensure(
        a?.platform_id === claim.platform_id &&
          a?.account_id === claim.account_id,
        409,
        "Payout account mapping changed.",
      );
      const cursorHash = last ? hash(last.id) : null;
      ensure(
        !cursorHash ||
          !(await one(
            db,
            "select id from private.bank_payout_scan_pages where scan_id=$1 and cycle=$2 and cursor_hash=$3",
            [s.id, s.cycle, cursorHash],
          )),
        409,
        "Repeated payout page.",
      );
      const inserted = await rows(
        db,
        `insert into private.bank_payouts(connect_id,provider_id)
        select $1,unnest($2::text[]) on conflict(connect_id,provider_id) do nothing returning id`,
        [s.connect_id, ids],
      );
      // List results discover identities only. Current retrieval performs status,
      // binding and notification checks, including callbacks racing this scan.
      await db.query(
        `insert into private.bank_payout_scan_pages(scan_id,cycle,page,cursor_hash,identities_hash,item_count,discovered,complete)
        values($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          s.id,
          s.cycle,
          s.pages + 1,
          cursorHash,
          hash(JSON.stringify(page.data)),
          ids.length,
          inserted.length,
          !page.has_more,
        ],
      );
      await db.query(
        `update private.bank_payout_scans set revision=revision+1,pages=pages+1,discovered=discovered+$2,
        cursor=$3,cursor_created=$4,in_progress=$5,attempts=0,error_code=null,claim_token=null,lease_until=null,
        retry_count=case when $5 then retry_count else 0 end,
        last_completed_at=case when $5 then last_completed_at else clock_timestamp() end,
        next_attempt_at=clock_timestamp()+case when $5 then interval '5 seconds' else interval '6 hours' end where id=$1`,
        [
          s.id,
          inserted.length,
          page.has_more ? last!.id : null,
          page.has_more ? last!.created : null,
          page.has_more,
        ],
      );
      await observeBankPayoutHealth(db, "scan", s.id, false);
      if (!page.has_more)
        await audit(db, null, "bank_payout.discovery_completed", s.id, {
          cycle: s.cycle,
          pages: s.pages + 1,
          discovered: s.discovered + inserted.length,
        });
      return true;
    });
  } catch (error: any) {
    await transaction(async (db) => {
      const s = await one(
        db,
        "select *,lease_until>clock_timestamp() leased from private.bank_payout_scans where id=$1 for update",
        [claim.id],
      );
      if (!s || s.claim_token !== claim.claim_token || !s.leased) return;
      const code =
        claim.pages >= 10000
          ? "page_limit"
          : error?.status === 409 || error?.name === "ZodError"
            ? "invalid_page"
            : "unavailable";
      await db.query(
        `update private.bank_payout_scans set revision=revision+1,error_code=$2,claim_token=null,lease_until=null,
        next_attempt_at=clock_timestamp()+least(3600,30*power(2,attempts-1))*interval '1 second' where id=$1`,
        [s.id, code],
      );
      if (s.attempts >= 6)
        await observeBankPayoutHealth(db, "scan", s.id, true);
    });
    return false;
  }
}
export async function discoverBankPayouts(
  provider?: BankPayoutDiscoveryProvider,
) {
  if (!provider && !connectConfigured()) return;
  provider ??= new StripeBankPayoutProvider();
  const claim = await claimBankPayoutScan(provider.platformId);
  if (claim) await scanBankPayoutPage(claim, provider);
}
export const bankPayoutScanProjection = `s.id,s.revision,s.in_progress,s.pages,s.discovered,s.attempts,s.retry_count,s.error_code,s.last_completed_at,s.next_attempt_at,s.created_at`;
export const bankPayoutScanQueueSQL = `select ${bankPayoutScanProjection},p.full_name,s.created_at queue_time,concat(s.id,' ',p.full_name,' ',s.error_code) search_text
 from private.bank_payout_scans s join private.connect_accounts a on a.id=s.connect_id join public.profiles p on p.id=a.user_id`;
