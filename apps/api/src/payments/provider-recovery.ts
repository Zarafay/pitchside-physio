import {financeAuthority} from "../finance-access.ts";
import Stripe from "stripe";
import { randomUUID } from "node:crypto";
import { ensure, one, rows, pool, transaction, type DB } from "../db.ts";
import { admins, audit, emit } from "../events.ts";
import {
  projectProviderEvent,
  storeProviderEvent,
  supportedProviderEvents,
} from "./stripe-webhook.ts";

export const recoveryPolicy = {
  intervalSeconds: 300,
  overlapSeconds: 3600,
  lagSeconds: 120,
  retentionSeconds: 30 * 86400,
  leaseSeconds: 45,
  maxFailures: 5,
};
export interface RecoveryProvider {
  accountId: string;
  verifyAccount(): Promise<void>;
  listEvents(window: {
    start: number;
    end: number;
    cursor: string | null;
  }): Promise<{ data: Stripe.Event[]; has_more: boolean }>;
}
export function recoveryConfigured() {
  return (
    process.env.STRIPE_RECOVERY_ENABLED === "true" &&
    process.env.PAYMENT_PROVIDER === "stripe_test" &&
    !!process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_") &&
    /^acct_[A-Za-z0-9_]+$/.test(process.env.STRIPE_ACCOUNT_ID || "")
  );
}
export class StripeRecoveryProvider implements RecoveryProvider {
  readonly accountId: string;
  private client: Stripe;
  constructor(httpClient?: ReturnType<typeof Stripe.createFetchHttpClient>) {
    ensure(recoveryConfigured(), 503, "Provider recovery is not configured.");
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
      types: [...supportedProviderEvents],
      limit: 100,
      ...(w.cursor ? { starting_after: w.cursor } : {}),
    });
  }
}
async function incident(db: DB, run: any, reason: string) {
  await emit(
    db,
    "finance.reconciliation_mismatch",
    "operations",
    run.id,
    null,
    await admins(db, "finance"),
    { reason, recovery_run_id: run.id, recovery_retry_count: run.retry_count },
  );
}

export async function claimRecovery(db: DB, accountId: string) {
  ensure(
    /^acct_[A-Za-z0-9_]+$/.test(accountId),
    400,
    "Invalid provider account.",
  );
  // Coordinates start and restart without holding a database lock over HTTP.
  if (
    !(await one(db, "select pg_try_advisory_xact_lock(827461,46) locked"))
      ?.locked
  )
    return null;
  const now = Number(
    (await one(db, "select extract(epoch from clock_timestamp()) epoch"))!
      .epoch,
  );
  let run = await one(
    db,
    "select * from private.provider_recovery_runs where status<>'succeeded' for update",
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
      "select * from private.provider_recovery_runs where status='succeeded' order by window_end desc,created_at desc limit 1",
    );
    if (
      last &&
      new Date(last.finished_at).getTime() +
        recoveryPolicy.intervalSeconds * 1000 >
        now * 1000
    )
      return null;
    const first = await one(
      db,
      "select floor(extract(epoch from min(created_at)))::bigint epoch from private.payment_attempts",
    );
    if (!first?.epoch) return null;
    const start = last
      ? Math.max(
          Number(first.epoch),
          Number(last.window_end) - recoveryPolicy.overlapSeconds,
        )
      : Number(first.epoch);
    const end = Math.floor(now) - recoveryPolicy.lagSeconds;
    if (start > end) return null;
    run = await one(
      db,
      "insert into private.provider_recovery_runs(account_id,window_start,window_end) values($1,$2,$3) returning *",
      [last?.account_id || accountId, start, end],
    );
  }
  const reason =
    run.account_id !== accountId
      ? "recovery_account_mismatch"
      : Number(run.window_start) <= now - recoveryPolicy.retentionSeconds
        ? "recovery_retention_gap"
        : null;
  if (reason) {
    await db.query(
      "update private.provider_recovery_runs set status='review',error=$2,claim_token=null,lease_until=null where id=$1",
      [run.id, reason],
    );
    await incident(db, run, reason);
    return null;
  }
  return one(
    db,
    "update private.provider_recovery_runs set status='running',claim_token=$2,lease_until=clock_timestamp()+($3*interval '1 second') where id=$1 returning *",
    [run.id, randomUUID(), recoveryPolicy.leaseSeconds],
  );
}

export async function commitRecoveryPage(
  db: DB,
  claim: any,
  page: { data: Stripe.Event[]; has_more: boolean },
) {
  const run = await one(
    db,
    "select * from private.provider_recovery_runs where id=$1 and status='running' and claim_token=$2 and lease_until>clock_timestamp() for update",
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
  const projected = page.data.map(projectProviderEvent),
    seen = new Set<string>();
  const anchor = run.cursor
    ? await one(
        db,
        "select event_created from private.provider_recovery_events where run_id=$1 and event_id=$2",
        [run.id, run.cursor],
      )
    : null;
  ensure(!run.cursor || anchor, 409, "Recovery cursor evidence is missing.");
  let previous = anchor ? Number(anchor.event_created) : Number(run.window_end);
  for (const e of projected) {
    ensure(
      e.supported &&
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
  for (const e of projected) {
    await storeProviderEvent(db, e, "provider_api", run.account_id);
    await db.query(
      "insert into private.provider_recovery_events(run_id,event_id,event_created) values($1,$2,$3)",
      [run.id, e.id, e.created],
    );
  }
  // Lock waits above may outlive the lease. Roll back the page if ownership expired.
  ensure(
    (
      await one(
        db,
        "select lease_until>clock_timestamp() valid from private.provider_recovery_runs where id=$1",
        [run.id],
      )
    )?.valid,
    409,
    "Recovery lease expired.",
  );
  await db.query(
    `update private.provider_recovery_runs set status=$2,cursor=$3,pages=pages+1,events_seen=events_seen+$4,failures=0,error=null,
    claim_token=null,lease_until=null,next_attempt_at=clock_timestamp(),finished_at=case when $2='succeeded' then clock_timestamp() else null end where id=$1`,
    [
      run.id,
      page.has_more ? "pending" : "succeeded",
      projected.at(-1)?.id || run.cursor,
      projected.length,
    ],
  );
  if (!page.has_more)
    await audit(db, null, "provider.recovery_completed", run.id, {
      window_start: run.window_start,
      window_end: run.window_end,
      pages: run.pages + 1,
      events_seen: run.events_seen + projected.length,
    });
  if (!page.has_more && run.retry_count > 0)
    await emit(
      db,
      "finance.recovery_resumed",
      "operations",
      run.id,
      null,
      await admins(db, "finance"),
      { recovery_run_id: run.id, recovery_retry_count: run.retry_count },
    );
  return true;
}
export async function failRecovery(
  db: DB,
  claim: any,
  reason = "recovery_fetch_or_validation_failed",
) {
  const run = await one(
    db,
    "select * from private.provider_recovery_runs where id=$1 and status='running' and claim_token=$2 and lease_until>clock_timestamp() for update",
    [claim.id, claim.claim_token],
  );
  if (!run) return false;
  const failed = run.failures + 1 >= recoveryPolicy.maxFailures;
  await db.query(
    "update private.provider_recovery_runs set status=$2,failures=failures+1,error=$3,claim_token=null,lease_until=null,next_attempt_at=clock_timestamp()+($4*interval '1 second') where id=$1",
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
export async function recoverProviderEvents(provider?: RecoveryProvider) {
  if (!provider && !recoveryConfigured()) return { status: "disabled" };
  const source = provider || new StripeRecoveryProvider();
  const claim = await transaction((db) => claimRecovery(db, source.accountId));
  if (!claim) return { status: "idle" };
  try {
    await source.verifyAccount();
    const page = await source.listEvents({
      start: Number(claim.window_start),
      end: Number(claim.window_end),
      cursor: claim.cursor,
    });
    const saved = await transaction((db) =>
      commitRecoveryPage(db, claim, page),
    );
    return { status: saved ? "page_saved" : "stale", run_id: claim.id };
  } catch {
    // No raw SDK errors, credentials, response bodies or financial payloads in logs.
    await transaction((db) => failRecovery(db, claim));
    return { status: "retry_or_review", run_id: claim.id };
  }
}
export async function recoveryStatus(db: DB = pool) {
  return {
    enabled: recoveryConfigured(),
    policy: recoveryPolicy,
    runs: await rows(
      db,
      `select id,account_id,window_start,window_end,status,pages,events_seen,failures,retry_count,error,created_at,finished_at,next_attempt_at from private.provider_recovery_runs order by created_at desc,id desc limit 10`,
    ),
  };
}
export async function retryRecovery(
  db: DB,
  id: string,
  actor: string,
  reason: string,
  sessionId?: string,
) {
  const run = await one(
    db,
    "select * from private.provider_recovery_runs where id=$1 for update",
    [id],
  );
  ensure(run, 404, "Recovery run not found.");
  await financeAuthority(db,actor,sessionId);
  ensure(
    run.status === "failed",
    409,
    "Only a failed recovery can be retried. Coverage/account gaps require separate reconciliation.",
  );
  await db.query(
    "update private.provider_recovery_runs set status='pending',failures=0,error=null,retry_count=retry_count+1,next_attempt_at=clock_timestamp() where id=$1",
    [id],
  );
  await audit(db, actor, "provider.recovery_retried", id, { reason });
  await emit(
    db,
    "finance.recovery_retried",
    "operations",
    id,
    actor,
    await admins(db, "finance"),
    { recovery_run_id: id, recovery_retry_count: run.retry_count + 1 },
  );
}

export function isRecoveryNotification(e: any) {
  return (
    [
      "finance.reconciliation_mismatch",
      "finance.recovery_retried",
      "finance.recovery_resumed",
    ].includes(e.event_type) && typeof e.metadata?.recovery_run_id === "string"
  );
}
export async function recoveryNotificationContext(
  db: DB,
  e: any,
  userId: string,
) {
  if (
    !isRecoveryNotification(e) ||
    e.resource_type !== "operations" ||
    e.resource_id !== e.metadata.recovery_run_id ||
    !e.recipient_ids.includes(userId)
  )
    return null;
  const r = await one(
    db,
    `select r.* from private.provider_recovery_runs r where r.id=$1 and exists(select 1 from public.profiles where id=$2 and private.has_staff_permission(id,'finance'))`,
    [e.resource_id, userId],
  );
  if (!r || r.retry_count !== e.metadata.recovery_retry_count) return null;
  const failure = e.event_type === "finance.reconciliation_mismatch";
  if (
    failure
      ? !["failed", "review"].includes(r.status)
      : e.event_type === "finance.recovery_resumed"
        ? r.status !== "succeeded"
        : !["pending", "running"].includes(r.status)
  )
    return null;
  return {
    href: "/admin?tab=provider_events",
    body: failure
      ? "Provider event recovery is held. Review the scan error and coverage window before retrying. A missing event does not establish that no payment or dispute movement occurred."
      : e.event_type === "finance.recovery_resumed"
        ? "The retried provider event scan has finished importing its window. Events still require processing; financial holds and settlement are unchanged."
        : "An administrator queued a provider event recovery retry. It will resume from the last committed page when sandbox recovery is enabled. This does not retry a customer payment.",
  };
}
