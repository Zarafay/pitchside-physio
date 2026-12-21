import { currentFinance } from "../finance-access.ts";
import type { User } from "../auth.ts";
import type { Express } from "express";
import { financeStaff } from "../auth.ts";
import { auditStaffRead } from "../staff-read-audit.ts";
import { z } from "zod";
import Stripe from "stripe";
import { randomUUID } from "node:crypto";
import { ensure, one, rows, pool, transaction, type DB } from "../db.ts";
import { admins, audit, emit } from "../events.ts";
import {
  projectAdvertRefundEvent,
  storeAdvertRefundEvent,
  advertRefundEventTypes,
} from "./advert-refund-events.ts";

export const advertRefundScanPolicy = {
  intervalSeconds: 300,
  overlapSeconds: 3600,
  lagSeconds: 120,
  retentionSeconds: 30 * 86400,
  leaseSeconds: 45,
  maxFailures: 5,
};
export interface AdvertRefundScanProvider {
  accountId: string;
  verifyAccount(): Promise<void>;
  listEvents(window: {
    start: number;
    end: number;
    cursor: string | null;
  }): Promise<{ data: Stripe.Event[]; has_more: boolean }>;
}
export function advertRefundScanConfigured() {
  return (
    process.env.APP_ENV === "local" &&
    process.env.STRIPE_ADVERT_REFUND_SCAN_ENABLED === "true" &&
    process.env.PAYMENT_PROVIDER === "stripe_test" &&
    !!process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_") &&
    /^acct_[A-Za-z0-9_]+$/.test(process.env.STRIPE_ACCOUNT_ID || "")
  );
}
export class StripeAdvertRefundScanProvider implements AdvertRefundScanProvider {
  readonly accountId: string;
  private client: Stripe;
  constructor(httpClient?: ReturnType<typeof Stripe.createFetchHttpClient>) {
    ensure(
      advertRefundScanConfigured(),
      503,
      "Provider recovery is not configured.",
    );
    this.accountId = process.env.STRIPE_ACCOUNT_ID!;
    this.client = new Stripe(process.env.STRIPE_SECRET_KEY!, {
      timeout: 10000,
      maxNetworkRetries: 0,
      ...(httpClient ? { httpClient } : {}),
    });
  }
  async verifyAccount() {
    const account = await this.client.accounts.retrieveCurrent();
    ensure(account.id === this.accountId, 409, "Provider account mismatch.");
  }
  async listEvents(w: { start: number; end: number; cursor: string | null }) {
    // No delivery_success filter: an acknowledged callback may still be absent
    // after local data loss. No Connect header or browser-selected account.
    return this.client.events.list({
      created: { gte: w.start, lte: w.end },
      types: [...advertRefundEventTypes],
      limit: 100,
      ...(w.cursor ? { starting_after: w.cursor } : {}),
    });
  }
}
async function incident(db: DB, run: any, reason: string) {
  await emit(
    db,
    "finance.reconciliation_mismatch",
    "advert_refund_recovery_run",
    run.id,
    null,
    await admins(db, "finance"),
    {
      reason,
      advert_refund_scan_id: run.id,
      recovery_retry_count: run.retry_count,
    },
  );
}

export async function claimAdvertRefundScan(db: DB, accountId: string) {
  ensure(
    /^acct_[A-Za-z0-9_]+$/.test(accountId),
    400,
    "Invalid provider account.",
  );
  // Separate from PaymentIntent coverage: an earlier payment scan says nothing
  // about refund events. Start at the oldest order, including external refunds
  // created before a local refund instruction exists.
  // Coordinates start and restart without holding a database lock over HTTP.
  if (
    !(await one(db, "select pg_try_advisory_xact_lock(827461,131) locked"))
      ?.locked
  )
    return null;
  const now = Number(
    (await one(db, "select extract(epoch from clock_timestamp()) epoch"))!
      .epoch,
  );
  let run = await one(
    db,
    "select * from private.advert_refund_recovery_runs where status<>'succeeded' for update",
  );
  if (
    run &&
    (["failed", "review"].includes(run.status) ||
      new Date(run.next_attempt_at).getTime() > now * 1000 ||
      (run.status === "running" &&
        new Date(run.lease_until).getTime() > now * 1000))
  )
    return null;
  if (!run) {
    const last = await one(
      db,
      "select * from private.advert_refund_recovery_runs where status='succeeded' order by window_end desc,created_at desc limit 1",
    );
    if (
      last &&
      new Date(last.finished_at).getTime() +
        advertRefundScanPolicy.intervalSeconds * 1000 >
        now * 1000
    )
      return null;
    const first = await one(
      db,
      "select floor(extract(epoch from created_at))::bigint epoch,platform_id from private.advert_payment_orders order by created_at,id limit 1",
    );
    if (!first?.epoch) return null;
    const start = last
      ? Math.max(
          Number(first.epoch),
          Number(last.window_end) - advertRefundScanPolicy.overlapSeconds,
        )
      : Number(first.epoch);
    const end = Math.floor(now) - advertRefundScanPolicy.lagSeconds;
    if (start > end) return null;
    run = await one(
      db,
      "insert into private.advert_refund_recovery_runs(account_id,window_start,window_end) values($1,$2,$3) returning *",
      [last?.account_id || first.platform_id, start, end],
    );
  }
  const reason =
    run.account_id !== accountId ||
    !!(await one(
      db,
      "select 1 from private.advert_payment_orders where platform_id<>$1 limit 1",
      [run.account_id],
    ))
      ? "recovery_account_mismatch"
      : Number(run.window_start) <=
          now - advertRefundScanPolicy.retentionSeconds
        ? "recovery_retention_gap"
        : null;
  if (reason) {
    await db.query(
      "update private.advert_refund_recovery_runs set status='review',error=$2,claim_token=null,lease_until=null where id=$1",
      [run.id, reason],
    );
    await incident(db, run, reason);
    return null;
  }
  return one(
    db,
    "update private.advert_refund_recovery_runs set status='running',claim_token=$2,lease_until=clock_timestamp()+($3*interval '1 second') where id=$1 returning *",
    [run.id, randomUUID(), advertRefundScanPolicy.leaseSeconds],
  );
}

export async function commitAdvertRefundScanPage(
  db: DB,
  claim: any,
  page: { data: Stripe.Event[]; has_more: boolean },
) {
  const run = await one(
    db,
    "select * from private.advert_refund_recovery_runs where id=$1 and status='running' and claim_token=$2 and lease_until>clock_timestamp() for update",
    [claim.id, claim.claim_token],
  );
  if (!run) return false;
  ensure(
    page &&
      Array.isArray(page.data) &&
      page.data.length <= 100 &&
      typeof page.has_more === "boolean" &&
      (!page.has_more || page.data.length > 0),
    502,
    "Invalid provider recovery page.",
  );
  const projected = page.data.map((event) => {
      const projected = projectAdvertRefundEvent(event, run.account_id);
      ensure(projected, 502, "Unsupported refund recovery event.");
      return projected;
    }),
    seen = new Set<string>();
  const anchor = run.cursor
    ? await one(
        db,
        "select event_created from private.advert_refund_recovery_events where run_id=$1 and event_id=$2",
        [run.id, run.cursor],
      )
    : null;
  ensure(!run.cursor || anchor, 409, "Recovery cursor evidence is missing.");
  let previous = anchor ? Number(anchor.event_created) : Number(run.window_end);
  for (const e of projected) {
    ensure(
      e.created >= Number(run.window_start) &&
        e.created <= previous &&
        !seen.has(e.id) &&
        e.id !== run.cursor,
      502,
      "Invalid provider recovery sequence.",
    );
    previous = e.created;
    seen.add(e.id);
  }
  // All events and the cursor commit together. A conflicting ID keeps the entire
  // page pending; it never advances coverage past discarded financial evidence.
  let imported = 0;
  for (const e of projected) {
    const relevant =
      e.managed ||
      !!(await one(
        db,
        `select 1 from private.advert_payment_orders a where a.platform_id=$1 and (a.provider_object_id=$2 or exists(select 1 from private.advert_refund_instructions i join private.advert_refund_executions x on x.instruction_id=i.id where i.order_id=a.id and x.provider_refund_id=$3))`,
        [run.account_id, e.payload.payment_intent, e.payload.id],
      ));
    const receipt = relevant
      ? await storeAdvertRefundEvent(db, e, run.account_id, "provider_api")
      : null;
    if (receipt) imported++;
    await db.query(
      "insert into private.advert_refund_recovery_events(run_id,event_id,event_created,fingerprint,advert_event_id) values($1,$2,$3,$4,$5)",
      [run.id, e.id, e.created, e.fingerprint, receipt?.id || null],
    );
  }
  // Lock waits above may outlive the lease. Roll back the page if ownership expired.
  ensure(
    (
      await one(
        db,
        "select lease_until>clock_timestamp() valid from private.advert_refund_recovery_runs where id=$1",
        [run.id],
      )
    )?.valid,
    409,
    "Recovery lease expired.",
  );
  await db.query(
    `update private.advert_refund_recovery_runs set status=$2,cursor=$3,pages=pages+1,events_seen=events_seen+$4,events_imported=events_imported+$5,failures=0,error=null,
    claim_token=null,lease_until=null,next_attempt_at=clock_timestamp(),finished_at=case when $2='succeeded' then clock_timestamp() else null end where id=$1`,
    [
      run.id,
      page.has_more ? "pending" : "succeeded",
      projected.at(-1)?.id || run.cursor,
      projected.length,
      imported,
    ],
  );
  if (!page.has_more)
    await audit(db, null, "advert.refund_scan_completed", run.id, {
      window_start: run.window_start,
      window_end: run.window_end,
      pages: run.pages + 1,
      events_seen: run.events_seen + projected.length,
    });
  if (!page.has_more && run.retry_count > 0)
    await emit(
      db,
      "finance.recovery_resumed",
      "advert_refund_recovery_run",
      run.id,
      null,
      await admins(db, "finance"),
      { advert_refund_scan_id: run.id, recovery_retry_count: run.retry_count },
    );
  return true;
}
export async function failAdvertRefundScan(
  db: DB,
  claim: any,
  reason = "recovery_fetch_or_validation_failed",
) {
  const run = await one(
    db,
    "select * from private.advert_refund_recovery_runs where id=$1 and status='running' and claim_token=$2 and lease_until>clock_timestamp() for update",
    [claim.id, claim.claim_token],
  );
  if (!run) return false;
  const failed = run.failures + 1 >= advertRefundScanPolicy.maxFailures;
  await db.query(
    "update private.advert_refund_recovery_runs set status=$2,failures=failures+1,error=$3,claim_token=null,lease_until=null,next_attempt_at=clock_timestamp()+($4*interval '1 second') where id=$1",
    [
      run.id,
      failed ? "failed" : "pending",
      reason,
      Math.min(3600, 15 * 2 ** run.failures),
    ],
  );
  if (failed) await incident(db, run, reason);
  return true;
}
export async function scanAdvertRefundEvents(
  provider?: AdvertRefundScanProvider,
) {
  if (!provider && !advertRefundScanConfigured()) return { status: "disabled" };
  const source = provider || new StripeAdvertRefundScanProvider();
  const claim = await transaction((db) =>
    claimAdvertRefundScan(db, source.accountId),
  );
  if (!claim) return { status: "idle" };
  try {
    await source.verifyAccount();
    const page = await source.listEvents({
      start: Number(claim.window_start),
      end: Number(claim.window_end),
      cursor: claim.cursor,
    });
    const saved = await transaction((db) =>
      commitAdvertRefundScanPage(db, claim, page),
    );
    return { status: saved ? "page_saved" : "stale", run_id: claim.id };
  } catch {
    // No raw SDK errors, credentials, response bodies or financial payloads in logs.
    await transaction((db) => failAdvertRefundScan(db, claim));
    return { status: "retry_or_review", run_id: claim.id };
  }
}
export async function advertRefundScanStatus(runId?: string, db: DB = pool) {
  return {
    enabled: advertRefundScanConfigured(),
    policy: advertRefundScanPolicy,
    runs: await rows(
      db,
      `select id,account_id,window_start,window_end,status,pages,events_seen,events_imported,failures,retry_count,error,created_at,finished_at,next_attempt_at from private.advert_refund_recovery_runs where ($1::uuid is null or id=$1) order by created_at desc,id desc limit 10`,
      [runId || null],
    ),
  };
}
export async function retryAdvertRefundScan(
  db: DB,
  id: string,
  u: User,
  reason: string,
) {
  const run = await one(
    db,
    "select * from private.advert_refund_recovery_runs where id=$1 for update",
    [id],
  );
  ensure(run, 404, "Recovery run not found.");
  ensure(u.auth_session_id, 403, "A current finance session is required.");
  await currentFinance(db, u, true);
  ensure(
    run.status === "failed",
    409,
    "Only a failed recovery can be retried. Coverage/account gaps require separate reconciliation.",
  );
  await db.query(
    "update private.advert_refund_recovery_runs set status='pending',failures=0,error=null,retry_count=retry_count+1,next_attempt_at=clock_timestamp() where id=$1",
    [id],
  );
  await audit(db, u.id, "advert.refund_scan_retried", id, { reason });
  await emit(
    db,
    "finance.recovery_retried",
    "advert_refund_recovery_run",
    id,
    u.id,
    await admins(db, "finance"),
    { advert_refund_scan_id: id, recovery_retry_count: run.retry_count + 1 },
  );
}

export function advertRefundScanRoutes(app: Express) {
  app.get("/api/v1/admin/advert-refund-recovery", async (req, res) => {
    const u = financeStaff(req),
      v = z.object({ q: z.uuid().optional() }).strict().parse(req.query);
    const result = await advertRefundScanStatus(v.q);
    await auditStaffRead(
      u,
      req.authSessionId,
      "finance_advert_refund_recovery",
      v.q || null,
      "finance",
    );
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  });
  app.post(
    "/api/v1/admin/advert-refund-recovery/:id/retry",
    async (req, res) => {
      const u = financeStaff(req),
        id = z.uuid().parse(req.params.id),
        v = z
          .object({ reason: z.string().trim().min(10).max(1000) })
          .strict()
          .parse(req.body);
      await transaction((db) =>
        retryAdvertRefundScan(
          db,
          id,
          { ...u, auth_session_id: req.authSessionId },
          v.reason,
        ),
      );
      res.setHeader("Cache-Control", "no-store");
      res.json({ queued: true });
    },
  );
}
