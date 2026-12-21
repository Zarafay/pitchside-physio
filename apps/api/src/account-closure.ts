import { randomUUID } from "node:crypto";
import { authAdmin } from "./auth.ts";
import { pool, one, rows, transaction, ensure } from "./db.ts";
import { audit, emit, admins } from "./events.ts";
import { deletionHolds } from "./deletion-requests.ts";

export const closurePolicy = {
  id: "local-provisional-v1",
  approved_for_launch: false,
  notice:
    "Closure permanently removes sign-in access, your profile details, credentials, photo and personal message contributions, including staff replies to guest enquiries. Structured booking/payment records, support status, staff audit history and email recovery reasons, historical job/case text, security/provider audit and backups remain subject to retention review. Guest enquiries are not linked to accounts by email address. This is not complete erasure of all records.",
};
export const closureEvents = new Set([
  "account.closure_ready",
  "account.closure_started",
  "account.closed",
  "account.closure_failed",
]);

export async function startAccountClosure(
  uid: string,
  id: string,
  version: number,
) {
  return transaction(async (db) => {
    await db.query(
      "select pg_advisory_xact_lock(hashtextextended('closure-admin-count',0))",
    );
    // Uploads use the shared form of this lock for their entire storage write.
    await db.query(
      "select pg_advisory_xact_lock(hashtextextended('account-storage:'||$1,0))",
      [uid],
    );
    await db.query(
      "select pg_advisory_xact_lock(hashtextextended('advert-payer:'||$1,0))",
      [uid],
    );
    const p = await one(
      db,
      "select * from public.profiles where id=$1 for update",
      [uid],
    );
    const r = await one(
      db,
      "select *,ready_until>clock_timestamp() ready from private.deletion_requests where id=$1 and user_id=$2 for update",
      [id, uid],
    );
    ensure(
      p?.account_state === "active" && p.verification_status !== "suspended",
      409,
      "Account access changed.",
    );
    ensure(
      r?.status === "ready" &&
        r.ready &&
        r.version === version &&
        r.retention_policy === closurePolicy.id,
      409,
      "This closure review changed or expired. Request another review.",
    );
    const holds = await deletionHolds(db, uid);
    ensure(
      Object.values(holds.counts).every((n) => Number(n) === 0),
      409,
      "Outstanding responsibilities must be resolved before closure.",
    );
    ensure(
      !(await one(
        db,
        "select 1 from public.credentials where user_id=$1 and storage_path is not null and storage_path not like $2",
        [uid, `${uid}/%`],
      )),
      409,
      "A document storage reference needs an administrator review.",
    );
    await db.query(
      "update private.deletion_requests set status='closing',version=version+1,updated_at=clock_timestamp() where id=$1",
      [id],
    );
    await db.query(
      "insert into private.account_closures(request_id,user_id,receipt_email) values($1,$2,$3)",
      [id, uid, p.email],
    );
    await db.query("select private.freeze_closing_account($1,$2)", [id, uid]);
    await audit(db, uid, "account.closure_started", id, {
      policy: closurePolicy.id,
    });
    await emit(
      db,
      "account.closure_started",
      "deletion_request",
      id,
      uid,
      [uid, ...(await admins(db))],
      { version: r.version + 1 },
    );
    return { status: "closing", notice: closurePolicy.notice };
  });
}

export async function closureContext(db: any, e: any, uid: string) {
  const r = await one(
    db,
    "select r.*,c.receipt_email,c.receipt_expires_at,c.status cleanup_status from private.deletion_requests r left join private.account_closures c on c.request_id=r.id where r.id=$1",
    [e.resource_id],
  );
  if (!r || r.version !== e.metadata?.version) return null;
  const expected =
    e.event_type === "account.closure_ready"
      ? "ready"
      : e.event_type === "account.closed"
        ? "closed"
        : "closing";
  if (r.status !== expected) return null;
  if (
    e.event_type === "account.closure_failed" &&
    r.cleanup_status !== "failed"
  )
    return null;
  if (
    e.event_type === "account.closure_started" &&
    !["queued", "running"].includes(r.cleanup_status)
  )
    return null;
  const own = uid === r.user_id;
  const p = await one(
    db,
    "select is_admin,verification_status,account_state from public.profiles where id=$1",
    [uid],
  );
  if (
    !p ||
    (!own &&
      (!p.is_admin ||
        p.verification_status === "suspended" ||
        p.account_state !== "active"))
  )
    return null;
  if (
    own &&
    e.event_type === "account.closure_ready" &&
    (p.account_state !== "active" ||
      p.verification_status === "suspended" ||
      new Date(r.ready_until) <= new Date())
  )
    return null;
  if (
    own &&
    e.event_type !== "account.closure_ready" &&
    (!r.receipt_email || new Date(r.receipt_expires_at) <= new Date())
  )
    return null;
  return {
    email:
      own && e.event_type !== "account.closure_ready"
        ? r.receipt_email
        : undefined,
    href: own
      ? e.event_type === "account.closure_ready"
        ? "/settings"
        : "/support"
      : "/admin?tab=privacy",
    body: own
      ? e.event_type === "account.closure_ready"
        ? `Your account closure review is ready. Sign in to Preferences and read the retention notice before confirming with your password. ${closurePolicy.notice}`
        : e.event_type === "account.closed"
          ? `Your account is closed and sign-in access has been removed. ${closurePolicy.notice} Contact Pitchside support for a broader privacy request.`
          : e.event_type === "account.closure_failed"
            ? "Sign-in access is closed, but some cleanup requires administrator attention. We have not marked cleanup complete. Contact Pitchside support for assistance."
            : "Your account closure has started and sign-in access is disabled. Cleanup is still in progress. We will email you when the local cleanup finishes."
      : "An account closure status changed. Open Admin → Privacy to review cleanup and retained records.",
  };
}

type ClosureAdapter = {
  clearStorage(uid: string): Promise<boolean>;
  deleteAuth(uid: string): Promise<void>;
};
const localAdapter: ClosureAdapter = {
  async clearStorage(uid) {
    const bucket = authAdmin.storage.from("credentials");
    const { data, error } = await bucket.list(uid, {
      limit: 100,
      sortBy: { column: "name", order: "asc" },
    });
    if (error || !data) throw Error("storage_list_failed");
    if (!data.length) return true;
    if (data.some((o) => !o.id || !/^[a-zA-Z0-9._-]{1,240}$/.test(o.name)))
      throw Error("storage_reference_review");
    const removed = await bucket.remove(data.map((o) => `${uid}/${o.name}`));
    if (removed.error) throw Error("storage_remove_failed");
    const check = await bucket.list(uid, {
      limit: 100,
      sortBy: { column: "name", order: "asc" },
    });
    if (
      check.error ||
      !check.data ||
      JSON.stringify(check.data.map((x) => x.name)) ===
        JSON.stringify(data.map((x) => x.name))
    )
      throw Error("storage_progress_unverified");
    return check.data.length === 0;
  },
  async deleteAuth(uid) {
    // Soft deletion is irreversible: Auth clears credentials, metadata,
    // identities, factors and sessions while preserving relational tombstones.
    const result = await authAdmin.auth.admin.deleteUser(uid, true);
    if (result.error) throw Error("auth_delete_failed");
  },
};

export async function claimAccountClosure() {
  return transaction(async (db) => {
    const c = await one(
      db,
      "select * from private.account_closures where (status='queued' and next_attempt_at<=clock_timestamp()) or (status='running' and lease_expires_at<=clock_timestamp()) order by created_at for update skip locked limit 1",
    );
    if (!c) return null;
    if (c.attempts >= 6) {
      await db.query(
        "update private.account_closures set status='failed',claim_token=null,lease_expires_at=null,error_code='cleanup_attempts_exhausted' where request_id=$1",
        [c.request_id],
      );
      const r = await one(
        db,
        "select version from private.deletion_requests where id=$1",
        [c.request_id],
      );
      await emit(
        db,
        "account.closure_failed",
        "deletion_request",
        c.request_id,
        null,
        [c.user_id, ...(await admins(db))],
        { version: r.version },
      );
      return null;
    }
    return one(
      db,
      "update private.account_closures set status='running',attempts=attempts+1,claim_token=$2,lease_expires_at=clock_timestamp()+interval '60 seconds' where request_id=$1 returning *",
      [c.request_id, randomUUID()],
    );
  });
}
export async function processAccountClosures(
  adapter: ClosureAdapter = localAdapter,
) {
  const c = await claimAccountClosure();
  if (c) await processClaimedClosure(c, adapter);
}
export async function processClaimedClosure(
  c: any,
  adapter: ClosureAdapter = localAdapter,
) {
  const owned =
    "request_id=$1 and claim_token=$2 and status='running' and lease_expires_at>clock_timestamp()";
  if (
    !(await one(pool, `select 1 from private.account_closures where ${owned}`, [
      c.request_id,
      c.claim_token,
    ]))
  )
    return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      (async () => {
        if (!c.storage_completed_at) {
          if (!(await adapter.clearStorage(c.user_id))) {
            await pool.query(
              `update private.account_closures set status='queued',attempts=0,claim_token=null,lease_expires_at=null,next_attempt_at=clock_timestamp() where ${owned}`,
              [c.request_id, c.claim_token],
            );
            return;
          }
          if (
            !(await one(
              pool,
              `update private.account_closures set storage_completed_at=clock_timestamp() where ${owned} returning request_id`,
              [c.request_id, c.claim_token],
            ))
          )
            return;
        }
        if (!c.auth_completed_at) {
          await adapter.deleteAuth(c.user_id);
          if (
            !(await one(
              pool,
              `update private.account_closures set auth_completed_at=clock_timestamp() where ${owned} returning request_id`,
              [c.request_id, c.claim_token],
            ))
          )
            return;
        }
        await transaction(async (db) => {
          await db.query("set local statement_timeout='10s'");
          const done = await one(
            db,
            "select private.finish_account_closure($1,$2) done",
            [c.request_id, c.claim_token],
          );
          if (!done?.done) return;
          const r = await one(
            db,
            "select version from private.deletion_requests where id=$1",
            [c.request_id],
          );
          await audit(db, null, "account.closed", c.request_id, {
            policy: closurePolicy.id,
            retention_review_required: true,
          });
          await emit(
            db,
            "account.closed",
            "deletion_request",
            c.request_id,
            null,
            [c.user_id, ...(await admins(db))],
            { version: r.version },
          );
        });
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error("cleanup_deadline")), 30000);
      }),
    ]);
  } catch {
    await transaction(async (db) => {
      const failed = await one(
        db,
        `update private.account_closures set status=case when attempts>=6 then 'failed' else 'queued' end,error_code='cleanup_needs_retry',claim_token=null,lease_expires_at=null,next_attempt_at=clock_timestamp()+interval '30 seconds' where ${owned} returning status`,
        [c.request_id, c.claim_token],
      );
      if (failed?.status === "failed") {
        const r = await one(
          db,
          "select version from private.deletion_requests where id=$1",
          [c.request_id],
        );
        await emit(
          db,
          "account.closure_failed",
          "deletion_request",
          c.request_id,
          null,
          [c.user_id, ...(await admins(db))],
          { version: r.version },
        );
      }
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function purgeClosureAddresses() {
  await transaction(async (db) => {
    const due = await rows(
      db,
      "select request_id,user_id from private.account_closures where receipt_expires_at<=clock_timestamp() and (receipt_email is not null or exists(select 1 from private.deliveries d where d.user_id=account_closures.user_id and d.smtp_recipient is not null)) order by receipt_expires_at for update skip locked limit 100",
    );
    for (const c of due) {
      await db.query(
        "update private.account_closures set receipt_email=null where request_id=$1",
        [c.request_id],
      );
      await db.query(
        "update private.deliveries set smtp_recipient=null,smtp_message_id=null,smtp_content_hash=null,capture_id=null,reconciled_at=null,reconciled_by=null where user_id=$1",
        [c.user_id],
      );
    }
  });
}
