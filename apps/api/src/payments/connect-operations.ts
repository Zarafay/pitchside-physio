import { auditStaffRead } from "../staff-read-audit.ts";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Express } from "express";
import { financeStaff, type User } from "../auth.ts";
import { pool, one, transaction, ensure, type DB } from "../db.ts";
import { currentFinance } from "../finance-access.ts";
import { audit } from "../events.ts";
import { readAdminPage } from "../admin-page.ts";
import {
  connectSnapshot,
  StripeConnectProvider,
  type ConnectProvider,
} from "./connect-provider.ts";

const common = {
  request_id: z.uuid(),
  expected_revision: z.number().int().positive().max(2147483646),
};
const command = z.discriminatedUnion("action", [
  z
    .object({
      ...common,
      action: z.literal("reconcile"),
      candidate_id: z
        .string()
        .regex(/^acct_[A-Za-z0-9_]+$/)
        .max(128),
      reason: z.literal("provider_dashboard_review"),
    })
    .strict(),
  z
    .object({
      ...common,
      action: z.literal("retry"),
      reason: z.enum(["transient_provider_failure", "configuration_corrected"]),
    })
    .strict(),
]);
const feedback = {
  linked:
    "Verified account linked. A provider refresh is queued; this does not approve payouts or move money.",
  retried:
    "Provider refresh queued. The worker will recheck practitioner eligibility; no money was moved.",
};
export async function recoveryAdmin(db: DB, u: User, lock = false) {
  await currentFinance(db, u, lock);
  ensure(
    u.auth_session_id,
    403,
    "An active administrator session is required.",
  );
  const session = await one(
    db,
    "select * from private.active_auth_session($1,$2)",
    [u.auth_session_id, u.id],
  );
  ensure(
    session?.aal === "aal2" && session.factor_status === "verified",
    403,
    "Administrator authenticator verification changed. Sign in again.",
  );
}
function result(outcome: keyof typeof feedback, replayed: boolean) {
  return { outcome, message: feedback[outcome], replayed };
}
async function prior(db: DB, id: string, hash: string) {
  const p = await one(
    db,
    "select request_hash,outcome from private.connect_operations where request_id=$1",
    [id],
  );
  if (!p) return null;
  ensure(
    p.request_hash === hash,
    409,
    "This recovery command changed. Refresh before trying again.",
  );
  return result(p.outcome, true);
}
const accountSQL = `select *,create_lease_until>clock_timestamp() create_leased,sync_lease_until>clock_timestamp() sync_leased from private.connect_accounts where id=$1`;
function eligible(a: any, v: z.infer<typeof command>) {
  ensure(a, 404, "Payout account not found.");
  ensure(
    a.ops_revision === v.expected_revision,
    409,
    "This payout account changed. Refresh before reviewing it.",
  );
  ensure(
    !a.create_leased && !a.sync_leased,
    409,
    "A provider request is in progress. Refresh after it finishes.",
  );
  if (v.action === "reconcile") {
    ensure(
      !a.account_id && a.create_started_at,
      409,
      "Only an unbound setup attempt can be reconciled.",
    );
    ensure(
      v.candidate_id !== a.platform_id,
      409,
      "The platform account cannot be linked as a practitioner.",
    );
  } else {
    ensure(
      a.account_id && (a.sync_error || a.sync_attempts >= 6),
      409,
      "Only a failed provider refresh may be retried.",
    );
    ensure(
      a.ops_retry_count < 3,
      409,
      "Manual retry limit reached. Investigate the provider configuration.",
    );
  }
}
export async function connectOperation(
  id: string,
  u: User,
  input: unknown,
  provider?: ConnectProvider,
) {
  await recoveryAdmin(pool, u);
  const v = command.parse(input);
  const hash = createHash("sha256")
    .update(JSON.stringify([id, u.id, v]))
    .digest("hex");
  // Receipt and revision must come from one snapshot: a concurrent duplicate may
  // commit between two independent reads, otherwise a valid replay looks stale.
  const initial = await transaction(async (db) => {
    await db.query(
      "set transaction isolation level repeatable read, read only",
    );
    await recoveryAdmin(db, u);
    const replay = await prior(db, v.request_id, hash);
    if (replay) return { replay, snapshot: null };
    const snapshot = await one(db, accountSQL, [id]);
    eligible(snapshot, v);
    return { replay: null, snapshot };
  });
  if (initial.replay) return initial.replay;
  const snapshot = initial.snapshot;
  if (v.action === "reconcile") {
    const p = provider ?? new StripeConnectProvider();
    ensure(
      p.platformId === snapshot.platform_id,
      409,
      "Provider platform changed. Check configuration before reconciliation.",
    );
    // Read-only provider work is outside database locks. Never create a replacement account.
    try {
      await p.verifyPlatform();
      connectSnapshot(
        await p.retrieveAccount(v.candidate_id),
        id,
        v.candidate_id,
      );
    } catch {
      ensure(
        false,
        409,
        "Provider evidence could not verify this exact setup. Nothing was linked. Check the account reference and provider configuration.",
      );
    }
  }
  return transaction(async (db) => {
    // Profile -> account ordering matches the sync worker and account closure.
    await db.query(
      "select id from public.profiles where id=any($1::uuid[]) order by id for share",
      [[u.id, snapshot.user_id]],
    );
    await recoveryAdmin(db, u);
    await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
      `connect-op:${v.request_id}`,
    ]);
    const replay = await prior(db, v.request_id, hash);
    if (replay) return replay;
    const a = await one(db, accountSQL + " for update", [id]);
    eligible(a, v);
    let outcome: keyof typeof feedback;
    if (v.action === "reconcile") {
      ensure(
        a.platform_id === snapshot.platform_id &&
          a.user_id === snapshot.user_id,
        409,
        "Account mapping changed. Refresh before reviewing it.",
      );
      ensure(
        !(await one(
          db,
          "select id from private.connect_accounts where account_id=$1",
          [v.candidate_id],
        )),
        409,
        "This provider account is already linked.",
      );
      // Retain the financial mapping even if the subject is suspended. Worker eligibility remains separate.
      await db.query(
        `update private.connect_accounts set account_id=$2,create_token=null,create_lease_until=null,create_error=null,generation=generation+1,sync_attempts=0,sync_token=null,sync_lease_until=null,sync_error=null,next_sync_at=clock_timestamp() where id=$1`,
        [id, v.candidate_id],
      );
      await db.query(
        "update private.connect_webhooks set applied_at=clock_timestamp() where platform_id=$1 and account_id=$2 and applied_at is null",
        [a.platform_id, v.candidate_id],
      );
      outcome = "linked";
    } else {
      await db.query(
        `update private.connect_accounts set generation=generation+1,ops_retry_count=ops_retry_count+1,sync_attempts=0,sync_token=null,sync_lease_until=null,sync_error=null,next_sync_at=clock_timestamp() where id=$1`,
        [id],
      );
      outcome = "retried";
    }
    await db.query(
      "insert into private.connect_operations(request_id,connect_id,actor_id,request_hash,action,reason,outcome) values($1,$2,$3,$4,$5,$6,$7)",
      [v.request_id, id, u.id, hash, v.action, v.reason, outcome],
    );
    await audit(db, u.id, "connect.account_reviewed", id, {
      action: v.action,
      outcome,
      request_id: v.request_id,
      revision: v.expected_revision,
    });
    return result(outcome, false);
  });
}
// No provider identifiers, bank details, links, payloads, tokens or arbitrary free-text notes.
export const connectQueueSQL = `select a.id,p.full_name,a.state,a.account_id is not null linked,a.create_started_at,a.create_error,a.sync_error,a.sync_attempts,a.ops_revision revision,a.ops_retry_count retry_count,a.created_at,a.checked_at,a.create_lease_until,a.sync_lease_until,
  a.synced_generation=a.generation and a.sync_error is null and a.checked_at>clock_timestamp()-interval '1 day' current,
  a.created_at queue_time,concat(a.id,' ',p.full_name,' ',a.state,' ',a.create_error,' ',a.sync_error) search_text
  from private.connect_accounts a join public.profiles p on p.id=a.user_id`;
export async function connectOperationHistory(
  id: string,
  u: User,
  input: unknown,
) {
  return transaction(async (db) => {
    await db.query(
      "set transaction isolation level repeatable read, read only",
    );
    await currentFinance(db, u);
    ensure(
      await one(db, "select id from private.connect_accounts where id=$1", [
        id,
      ]),
      404,
      "Payout account not found.",
    );
    return readAdminPage(
      db,
      {
        sql: "select request_id id,action,reason,outcome,created_at,created_at queue_time,concat(action,' ',reason,' ',outcome) search_text from private.connect_operations where connect_id=$3",
        parameters: [id],
        newest: true,
      },
      [["all", "All recovery actions"]],
      ["connect-history", id],
      input,
    );
  });
}
export function connectOperationRoutes(app: Express) {
  app.post("/api/v1/admin/connect-accounts/:id", async (req, res) => {
    const u = financeStaff(req),
      id = z.uuid().parse(req.params.id);
    res.json(
      await connectOperation(
        id,
        { ...u, auth_session_id: req.authSessionId },
        req.body,
      ),
    );
  });
  app.get("/api/v1/admin/connect-accounts/:id/history", async (req, res) => {
    const u = financeStaff(req),
      id = z.uuid().parse(req.params.id);
    const result = await connectOperationHistory(id, u, req.query);
    await auditStaffRead(
      u,
      req.authSessionId,
      "finance_connect_history",
      id,
      "finance",
    );
    res.json(result);
  });
}
