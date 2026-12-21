import { createHash } from "node:crypto";
import { z } from "zod";
import { pool, one, rows, transaction, ensure } from "./db.ts";
import { observeIncident } from "./operational-incidents.ts";

const scopeSchema = z.string().regex(/^[a-z0-9][a-z0-9:_-]{0,99}$/);
const phaseSchema = z.enum([
  "snapshot",
  "dump",
  "restore",
  "compare",
  "cleanup",
]);
export type BackupPhase = z.infer<typeof phaseSchema>;
export const backupSourceKey = (scope: string) =>
  `backup:${createHash("sha256").update(scopeSchema.parse(scope)).digest("hex")}`;

export async function beginBackupVerification(scope: string) {
  return one(
    pool,
    "insert into private.backup_verification_runs(scope) values($1) returning *",
    [scopeSchema.parse(scope)],
  );
}
export async function backupVerificationPhase(id: string, phase: BackupPhase) {
  const row = await one(
    pool,
    "update private.backup_verification_runs set phase=$2 where id=$1 and status='running' returning id",
    [z.uuid().parse(id), phaseSchema.parse(phase)],
  );
  ensure(row, 409, "Backup verification is no longer running.");
}
export async function finishBackupVerification(
  id: string,
  status: "passed" | "failed",
  errorCode: "check_failed" | "interrupted" = "check_failed",
) {
  z.enum(["passed", "failed"]).parse(status);
  z.enum(["check_failed", "interrupted"]).parse(errorCode);
  return transaction(async (db) => {
    const identity = await one(
      db,
      "select scope from private.backup_verification_runs where id=$1",
      [z.uuid().parse(id)],
    );
    ensure(identity, 404, "Backup verification not found.");
    const sourceKey = backupSourceKey(identity.scope);
    // Serialize all completions for this source before consulting the watermark.
    await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
      sourceKey,
    ]);
    const run = await one(
      db,
      "select *,deadline_at<=clock_timestamp() overdue from private.backup_verification_runs where id=$1 for update",
      [id],
    );
    if (run.status !== "running") {
      ensure(
        run.status === status &&
          (status === "passed" || run.error_code === errorCode),
        409,
        "Backup result is already final.",
      );
      return run;
    }
    ensure(
      errorCode !== "interrupted" || run.overdue,
      409,
      "Backup verification deadline has not elapsed.",
    );
    ensure(
      status !== "passed" || (run.phase === "cleanup" && !run.overdue),
      409,
      "Backup cleanup must finish within the verification deadline.",
    );
    const saved = await one(
      db,
      "update private.backup_verification_runs set status=$2,error_code=$3,completed_at=clock_timestamp() where id=$1 returning *",
      [id, status, status === "failed" ? errorCode : null],
    );
    const newer = await one(
      db,
      "select 1 from private.backup_verification_runs where scope=$1 and revision>$2 and status<>'running' limit 1",
      [run.scope, run.revision],
    );
    if (!newer)
      await observeIncident(db, {
        kind: "ops.backup_restore_failed",
        component: "backup",
        sourceKey,
        revision: Number(run.revision),
        failing: status === "failed",
      });
    return saved;
  });
}

export async function monitorBackupVerifications() {
  const expired = await rows(
    pool,
    "select id from private.backup_verification_runs where status='running' and deadline_at<=clock_timestamp() order by deadline_at,id limit 25",
  );
  for (const run of expired) {
    try {
      await finishBackupVerification(run.id, "failed", "interrupted");
    } catch (error: any) {
      // A concurrent terminal result wins; all other persistence failures surface.
      if (error.status !== 409) throw error;
    }
  }
  return expired.length;
}

export async function runBackupVerification<T>(
  scope: string,
  work: (phase: (phase: BackupPhase) => Promise<void>) => Promise<T>,
) {
  const run = await beginBackupVerification(scope);
  try {
    const result = await work((phase) =>
      backupVerificationPhase(run.id, phase),
    );
    await finishBackupVerification(run.id, "passed");
    return result;
  } catch {
    try {
      const current = await one(
        pool,
        "select status from private.backup_verification_runs where id=$1",
        [run.id],
      );
      if (current?.status !== "failed")
        await finishBackupVerification(run.id, "failed");
    } catch {
      throw new Error(
        "Backup verification failed; durable result could not be confirmed. Check the local report and database availability.",
      );
    }
    throw new Error(
      "Backup verification failed. Review the safe run receipt and incident queue.",
    );
  }
}
