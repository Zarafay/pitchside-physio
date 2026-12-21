import { createHash, randomUUID } from "node:crypto";
import { authAdmin } from "./auth.ts";
import { pool, one, rows, transaction, ensure, type DB } from "./db.ts";
import {
  scanDocument,
  ScanError,
  type ScanResult,
} from "./document-scanner.ts";
import { emit, admins } from "./events.ts";
import {
  refreshVerification,
  notifyEligibilityRisk,
} from "./eligibility-review.ts";

export const hashDocument = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");
export const clearedCredentialSQL = (alias: string) =>
  `(${alias}.storage_path is null or exists(select 1 from private.document_scans ds where ds.credential_id=${alias}.id and ds.storage_path=${alias}.storage_path and ds.status='clean'))`;
export async function documentState(db: DB, c: any) {
  if (!c.storage_path) return "not_required";
  const scan = await one(
    db,
    "select status from private.document_scans where credential_id=$1 and storage_path=$2",
    [c.id, c.storage_path],
  );
  return scan?.status || "queued";
}
export async function downloadDocument(path: string) {
  const client = authAdmin.storage.from("credentials");
  // Supabase's per-download fetch parameters support an AbortSignal; a dead storage
  // service must not hold a worker lease indefinitely.
  const { data, error } = await client.download(
    path,
    {},
    { signal: AbortSignal.timeout(10000) },
  );
  if (error || !data) throw new ScanError("document_storage_unavailable");
  if (data.size < 1 || data.size > 10485760)
    throw new ScanError("document_size_invalid");
  return Buffer.from(await data.arrayBuffer());
}
export type DocumentClaim = {
  credential_id: string;
  storage_path: string;
  sha256: string | null;
  size_bytes: number | null;
  claim_token: string;
  attempts: number;
};
export async function claimDocument(): Promise<DocumentClaim | undefined> {
  return transaction(async (db) => {
    const expired = await rows(
      db,
      "select * from private.document_scans where status='scanning' and lease_expires_at<clock_timestamp() order by lease_expires_at for update skip locked limit 100",
    );
    for (const s of expired) {
      await db.query(
        "update private.document_scans set status=case when attempts>=4 then 'failed' else 'queued' end,claim_token=null,lease_expires_at=null,error_code='scan_lease_expired',next_attempt_at=now()+interval '30 seconds' where credential_id=$1",
        [s.credential_id],
      );
      if (s.attempts >= 4) await scanFailedEvent(db, s.credential_id);
    }
    const s = await one(
      db,
      "select * from private.document_scans where status='queued' and next_attempt_at<=clock_timestamp() order by created_at for update skip locked limit 1",
    );
    if (!s) return;
    const token = randomUUID();
    return one(
      db,
      "update private.document_scans set status='scanning',attempts=attempts+1,claim_token=$2,lease_expires_at=clock_timestamp()+interval '60 seconds',error_code=null where credential_id=$1 returning *",
      [s.credential_id, token],
    );
  });
}
async function scanFailedEvent(db: DB, id: string) {
  const c = await one(
    db,
    "select user_id from public.credentials where id=$1",
    [id],
  );
  if (c)
    await emit(db, "document.scan_failed", "credential", id, null, [
      c.user_id,
      ...(await admins(db, "verification")),
    ]);
}
export async function processDocumentClaim(
  claim: DocumentClaim,
  scanner: (bytes: Buffer) => Promise<ScanResult> = scanDocument,
  download: (path: string) => Promise<Buffer> = downloadDocument,
) {
  if (
    !(await one(
      pool,
      "select 1 from private.document_scans where credential_id=$1 and status='scanning' and claim_token=$2 and lease_expires_at>clock_timestamp() and storage_path=$3",
      [claim.credential_id, claim.claim_token, claim.storage_path],
    ))
  )
    return;
  let result: ScanResult | undefined,
    hash: string | undefined,
    size: number | undefined,
    code: string | undefined;
  try {
    const data = await download(claim.storage_path);
    hash = hashDocument(data);
    size = data.length;
    if (
      !size ||
      size > 10485760 ||
      (claim.sha256 && claim.sha256 !== hash) ||
      (claim.size_bytes && claim.size_bytes !== size)
    )
      throw new ScanError("document_integrity_mismatch");
    result = await scanner(data);
  } catch (e) {
    code = e instanceof ScanError ? e.code : "scan_failed";
  }
  await transaction(async (db) => {
    const c = await one(
      db,
      "select * from public.credentials where id=$1 for update",
      [claim.credential_id],
    );
    if (!c) return;
    const current = await one(
      db,
      "select *,lease_expires_at>clock_timestamp() as live from private.document_scans where credential_id=$1 for update",
      [c.id],
    );
    if (
      !current ||
      current.status !== "scanning" ||
      current.claim_token !== claim.claim_token ||
      !current.live ||
      c.storage_path !== claim.storage_path
    )
      return;
    const terminal =
      !!result ||
      claim.attempts >= 4 ||
      code === "document_integrity_mismatch" ||
      code === "document_size_invalid";
    const status = result?.status || (terminal ? "failed" : "queued");
    await db.query(
      "update private.document_scans set status=$2,sha256=coalesce(sha256,$3),size_bytes=coalesce(size_bytes,$4),engine=$5,error_code=$6,claim_token=null,lease_expires_at=null,next_attempt_at=now()+($7*interval '1 second'),completed_at=case when $8 then now() else null end where credential_id=$1",
      [
        c.id,
        status,
        hash || null,
        size || null,
        result?.engine || null,
        code || (result?.status === "blocked" ? "unsafe_document" : null),
        30 * 2 ** (claim.attempts - 1),
        terminal,
      ],
    );
    await db.query(
      "insert into private.audit(actor_id,event,resource_id,detail) values(null,'document.scan_result',$1,$2)",
      [c.id, { status, attempt: claim.attempts }],
    );
    if (result?.status === "clean") {
      // A clean recheck can restore previously approved, unchanged evidence.
      // Pending uploads still require an administrator's approval.
      if (c.status === "approved") {
        await refreshVerification(db, c.user_id);
        await notifyEligibilityRisk(db, c.user_id, null);
      }
      await emit(db, "verification.submitted", "credential", c.id, null, [
        c.user_id,
        ...(await admins(db, "verification")),
      ]);
    }
    if (result?.status === "blocked") {
      await db.query(
        "update public.credentials set status='rejected',review_note='This file did not pass the document safety check. Submit a new file.' where id=$1",
        [c.id],
      );
      await refreshVerification(db, c.user_id);
      await notifyEligibilityRisk(db, c.user_id, null);
      await emit(db, "document.upload_rejected", "credential", c.id, null, [
        c.user_id,
        ...(await admins(db, "verification")),
      ]);
    }
    if (status === "failed") await scanFailedEvent(db, c.id);
  });
}
export async function processDocumentScans(limit = 2) {
  for (let i = 0; i < limit; i++) {
    const claim = await claimDocument();
    if (!claim) break;
    await processDocumentClaim(claim);
  }
}
export async function cleanDocumentBytes(c: any) {
  const s = await one(
    pool,
    "select * from private.document_scans where credential_id=$1 and storage_path=$2 and status='clean'",
    [c.id, c.storage_path],
  );
  ensure(
    s?.sha256,
    409,
    "This document is quarantined until its safety check passes.",
  );
  const bytes = await downloadDocument(c.storage_path);
  if (hashDocument(bytes) !== s.sha256 || bytes.length !== s.size_bytes) {
    await transaction(async (db) => {
      const latest = await one(
        db,
        "select * from public.credentials where id=$1 for update",
        [c.id],
      );
      if (!latest) return;
      const changed = await one(
        db,
        "update private.document_scans set status='failed',error_code='document_integrity_mismatch',completed_at=now() where credential_id=$1 and status='clean' and sha256=$2 returning credential_id",
        [c.id, s.sha256],
      );
      if (changed) {
        await refreshVerification(db, latest.user_id);
        await notifyEligibilityRisk(db, latest.user_id, null);
        await scanFailedEvent(db, c.id);
      }
    });
    ensure(
      false,
      409,
      "Document integrity could not be verified. Contact support.",
    );
  }
  return bytes;
}
