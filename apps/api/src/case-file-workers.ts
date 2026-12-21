import { emitCleanup } from "./case-file-cleanup.ts";
import { randomUUID } from "node:crypto";
import { pool, one, rows, transaction, type DB } from "./db.ts";
import {
  scanDocument,
  ScanError,
  type ScanResult,
} from "./document-scanner.ts";
import {
  caseFileStore,
  caseFileHash,
  type CaseFileStore,
} from "./case-file-storage.ts";
import {
  touchCaseFiles,
  emitCaseFile,
  queueCaseFileRemoval,
} from "./case-files.ts";
export async function recoverCaseFileLeases() {
  await transaction(async (db) => {
    const candidates = await rows(
      db,
      `select f.id,f.case_id from private.case_files f join public.cases c on c.id=f.case_id where (f.status='uploading' and f.upload_expires_at<=clock_timestamp()) or (f.status='scanning' and f.scan_lease_expires_at<=clock_timestamp()) order by f.created_at limit 40 for update of c skip locked`,
    );
    for (const hint of candidates) {
      const f = await one(
        db,
        "select *,clock_timestamp() db_now from private.case_files where id=$1 for update",
        [hint.id],
      );
      if (!f) continue;
      if (
        f.status === "uploading" &&
        new Date(f.upload_expires_at) <= new Date(f.db_now)
      ) {
        const held = await one(
          db,
          "select pg_try_advisory_xact_lock(hashtextextended('case-file-upload:'||$1,0)) held",
          [f.id],
        );
        if (!held.held) continue;
        const failed = await one(
          db,
          "update private.case_files set status='failed',revision=revision+1,error_code='upload_expired' where id=$1 returning *",
          [f.id],
        );
        await queueCaseFileRemoval(db, f.storage_path);
        await touchCaseFiles(db, f.case_id);
        await emitCaseFile(db, failed, "dispute.file_failed");
      } else if (
        f.status === "scanning" &&
        new Date(f.scan_lease_expires_at) <= new Date(f.db_now)
      ) {
        const failed = f.scan_attempts >= 4;
        const changed = await one(
          db,
          "update private.case_files set status=$2,revision=revision+case when $3 then 1 else 0 end,scan_claim=null,scan_lease_expires_at=null,error_code='scan_lease_expired',next_scan_at=clock_timestamp()+interval '30 seconds' where id=$1 returning *",
          [f.id, failed ? "failed" : "queued", failed],
        );
        if (failed) {
          await touchCaseFiles(db, f.case_id);
          await emitCaseFile(db, changed, "dispute.file_failed");
        }
      }
    }
  });
}
export async function claimCaseFile() {
  return transaction(async (db) => {
    const candidate = await one(
      db,
      "select f.id from private.case_files f join public.cases c on c.id=f.case_id where f.status='queued' and f.next_scan_at<=clock_timestamp() order by f.next_scan_at,f.id limit 1 for update of c skip locked",
    );
    if (!candidate) return;
    return one(
      db,
      "update private.case_files set status='scanning',scan_attempts=scan_attempts+1,scan_claim=$2,scan_lease_expires_at=clock_timestamp()+interval '60 seconds',error_code=null where id=$1 and status='queued' returning *",
      [candidate.id, randomUUID()],
    );
  });
}
export async function processCaseFileClaim(
  claim: any,
  scanner: (bytes: Buffer) => Promise<ScanResult> = scanDocument,
  store: CaseFileStore = caseFileStore,
) {
  if (
    !(await one(
      pool,
      "select 1 from private.case_files where id=$1 and status='scanning' and scan_claim=$2 and scan_lease_expires_at>clock_timestamp()",
      [claim.id, claim.scan_claim],
    ))
  )
    return;
  let result: ScanResult | undefined, code: string | undefined;
  try {
    const bytes = await store.get(claim.storage_path);
    if (
      bytes.length !== claim.size_bytes ||
      caseFileHash(bytes) !== claim.sha256
    )
      throw new ScanError("file_integrity_mismatch");
    result = await scanner(bytes);
  } catch (error) {
    code = error instanceof ScanError ? error.code : "file_scan_unavailable";
  }
  return transaction(async (db) => {
    await db.query("select id from public.cases where id=$1 for update", [
      claim.case_id,
    ]);
    const current = await one(
      db,
      "select *,scan_lease_expires_at>clock_timestamp() live from private.case_files where id=$1 for update",
      [claim.id],
    );
    if (
      !current ||
      !current.live ||
      current.status !== "scanning" ||
      current.scan_claim !== claim.scan_claim
    )
      return;
    const terminal =
      !!result ||
      current.scan_attempts >= 4 ||
      code === "file_integrity_mismatch";
    const status = result?.status || (terminal ? "failed" : "queued");
    const changed = await one(
      db,
      `update private.case_files set status=$2,revision=revision+case when $3 then 1 else 0 end,scan_claim=null,scan_lease_expires_at=null,scanned_at=case when $4::text is not null then clock_timestamp() else null end,scan_engine=$4,error_code=$5,next_scan_at=clock_timestamp()+interval '30 seconds' where id=$1 returning *`,
      [current.id, status, terminal, result?.engine || null, code || null],
    );
    if (terminal) {
      await touchCaseFiles(db, current.case_id);
      await emitCaseFile(
        db,
        changed,
        status === "clean"
          ? "dispute.file_ready"
          : status === "blocked"
            ? "dispute.file_blocked"
            : "dispute.file_failed",
      );
    }
    return changed;
  });
}
export async function processCaseFiles() {
  await recoverCaseFileLeases();
  const claim = await claimCaseFile();
  if (claim) await processCaseFileClaim(claim);
}
export async function recoverCaseCleanupLeases() {
  return transaction(async (db) => {
    const expired = await rows(
      db,
      "select * from private.case_file_cleanup where status='removing' and lease_expires_at<=clock_timestamp() order by lease_expires_at,storage_path for update skip locked limit 40",
    );
    for (const row of expired) {
      const failed = row.attempts >= 6;
      const changed = await one(
        db,
        "update private.case_file_cleanup set status=$2,revision=revision+1,claim_token=null,lease_expires_at=null,error_code='cleanup_lease_expired',incident_open=incident_open or $3,last_failed_at=case when $3 then clock_timestamp() else last_failed_at end,next_attempt_at=clock_timestamp()+interval '30 seconds' where id=$1 returning *",
        [row.id, failed ? "failed" : "queued", failed],
      );
      if (failed) await emitCleanup(db, changed, "ops.media_cleanup_failed");
    }
    return expired.length;
  });
}
export async function claimCaseCleanup() {
  return transaction(claimCaseCleanupIn);
}
export async function claimCaseCleanupIn(db: DB) {
  const row = await one(
    db,
    "select * from private.case_file_cleanup where status in('queued','removed') and next_attempt_at<=clock_timestamp() order by next_attempt_at,storage_path for update skip locked limit 1",
  );
  if (!row) return;
  return one(
    db,
    "update private.case_file_cleanup set status='removing',revision=revision+1,cycle=cycle+case when status='removed' then 1 else 0 end,attempts=case when status='removed' then 1 else attempts+1 end,claim_token=$2,lease_expires_at=clock_timestamp()+interval '45 seconds' where id=$1 returning *",
    [row.id, randomUUID()],
  );
}
export async function processCaseCleanupClaim(
  claim: any,
  store: CaseFileStore = caseFileStore,
) {
  if (
    !(await one(
      pool,
      "select 1 from private.case_file_cleanup where id=$1 and status='removing' and claim_token=$2 and lease_expires_at>clock_timestamp()",
      [claim.id, claim.claim_token],
    ))
  )
    return;
  let success = false,
    errorCode = "object_cleanup_failed";
  try {
    // A failed safety check is still retained evidence. Only an unaccepted failed
    // upload or a deleted file record permits object removal.
    const owned = await one(
      pool,
      "select 1 from private.case_files where storage_path=$1 and (status<>'failed' or uploaded_at is not null)",
      [claim.storage_path],
    );
    if (owned) errorCode = "object_still_owned";
    else {
      await store.remove(claim.storage_path);
      success = true;
    }
  } catch {}
  return transaction(async (db) => {
    const row = await one(
      db,
      "select *,lease_expires_at>clock_timestamp() live from private.case_file_cleanup where id=$1 for update",
      [claim.id],
    );
    if (
      !row ||
      !row.live ||
      row.status !== "removing" ||
      row.claim_token !== claim.claim_token
    )
      return;
    const failed = !success && row.attempts >= 6;
    const changed = await one(
      db,
      "update private.case_file_cleanup set status=$2,revision=revision+1,removed_at=case when $3 then clock_timestamp() else removed_at end,claim_token=null,lease_expires_at=null,error_code=$4,next_attempt_at=clock_timestamp()+case when $3 then interval '1 hour' else interval '30 seconds' end,incident_open=case when $3 then false when $5 then true else incident_open end,last_failed_at=case when $5 then clock_timestamp() else last_failed_at end where id=$1 returning *",
      [
        row.id,
        success ? "removed" : failed ? "failed" : "queued",
        success,
        success ? null : errorCode,
        failed,
      ],
    );
    if (failed) await emitCleanup(db, changed, "ops.media_cleanup_failed");
    if (success && row.incident_open)
      await emitCleanup(db, changed, "ops.media_cleanup_recovered");
    return changed;
  });
}
export async function cleanupCaseFileObjects(
  store: CaseFileStore = caseFileStore,
) {
  await recoverCaseCleanupLeases();
  const claim = await claimCaseCleanup();
  if (claim) await processCaseCleanupClaim(claim, store);
}
