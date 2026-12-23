import {
  administratorSession,
  liveWorkspaceSession,
} from "./workspace-session.ts";
import { randomUUID } from "node:crypto";
import type { Express } from "express";
import { z } from "zod";
import { activeSession, admin, user, type User } from "./auth.ts";
import {
  pool,
  sessionPool,
  one,
  rows,
  transaction,
  ensure,
  AppError,
  type DB,
} from "./db.ts";
import { caseAccess, activeRespondent } from "./case-evidence.ts";
import { uuid, parties } from "./domain.ts";
import { emit, audit, admins } from "./events.ts";
import {
  caseFileInput,
  decodeCaseFile,
  caseFileHash,
  caseFileStore,
  type CaseFileStore,
} from "./case-file-storage.ts";

export const caseFileEvents = new Set([
  "dispute.file_received",
  "dispute.file_ready",
  "dispute.file_blocked",
  "dispute.file_failed",
  "dispute.file_retry_requested",
]);
const projection =
  "id,case_id,request_id,owner_id,label,mime,size_bytes,status,revision,created_at,uploaded_at,scanned_at";
export async function touchCaseFiles(db: DB, id: string) {
  await db.query(
    "update public.cases set review_version=review_version+1 where id=$1",
    [id],
  );
}
export async function emitCaseFile(
  db: DB,
  f: any,
  type: string,
  actor: string | null = null,
) {
  await emit(
    db,
    type,
    "case",
    f.case_id,
    actor,
    type === "dispute.file_received"
      ? [f.owner_id]
      : [f.owner_id, ...(await admins(db))],
    { file_id: f.id, file_revision: f.revision },
  );
}
export async function queueCaseFileRemoval(db: DB, path: string) {
  await db.query(
    "insert into private.case_file_cleanup(storage_path) values($1) on conflict(storage_path) do update set status='queued',revision=private.case_file_cleanup.revision+1,cycle=private.case_file_cleanup.cycle+1,attempts=0,next_attempt_at=clock_timestamp(),claim_token=null,lease_expires_at=null,removed_at=null",
    [path],
  );
}
async function uploadAuthority(
  db: DB,
  b: any,
  c: any,
  actor: User,
  requestId: string | null,
) {
  await activeRespondent(db, b, actor.id);
  if (requestId) {
    const r = await one(
      db,
      "select * from private.case_evidence_requests where id=$1 and case_id=$2",
      [requestId, c.id],
    );
    ensure(
      r?.respondent_id === actor.id,
      404,
      "Information request not found.",
    );
    ensure(
      r.status === "awaiting",
      409,
      "This information request is no longer accepting files.",
    );
  } else
    ensure(
      c.reporter_id === actor.id,
      403,
      "Only the original reporter can add unrequested supporting files.",
    );
  ensure(
    c.status !== "resolved" && b.status === "disputed",
    409,
    "This case is no longer accepting supporting files.",
  );
}
export async function uploadCaseFile(
  actor: User,
  caseId: string,
  input: z.infer<typeof caseFileInput>,
  store: CaseFileStore = caseFileStore,
) {
  const bytes = decodeCaseFile(input.content, input.mime),
    hash = caseFileHash(bytes);
  const prepared = await transaction(async (db) => {
    const { b, c } = await caseAccess(db, caseId, actor, true);
    const old = await one(
      db,
      "select * from private.case_files where case_id=$1 and owner_id=$2 and upload_key=$3",
      [caseId, actor.id, input.upload_key],
    );
    if (old) {
      ensure(
        old.sha256 === hash &&
          old.size_bytes === bytes.length &&
          old.mime === input.mime &&
          old.label === input.label &&
          old.request_id === input.request_id,
        409,
        "This upload key was already used for a different file.",
      );
      return { file: old, created: false };
    }
    await uploadAuthority(db, b, c, actor, input.request_id);
    const quota = await one(
      db,
      "select count(*)::int total,count(*) filter(where status not in('failed','blocked'))::int active from private.case_files where case_id=$1 and owner_id=$2",
      [caseId, actor.id],
    );
    ensure(
      quota.total < 20 && quota.active < 5,
      409,
      "This case has reached your supporting-file limit. Contact support before adding more.",
    );
    const id = randomUUID();
    const file = await one(
      db,
      `insert into private.case_files(id,case_id,request_id,owner_id,upload_key,label,storage_path,sha256,size_bytes,mime) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning *`,
      [
        id,
        caseId,
        input.request_id,
        actor.id,
        input.upload_key,
        input.label,
        `${caseId}/${id}`,
        hash,
        bytes.length,
        input.mime,
      ],
    );
    await touchCaseFiles(db, caseId);
    await audit(db, actor.id, "case.file_upload_started", caseId, {
      file_id: id,
    });
    return { file, created: true };
  });
  if (!prepared.created)
    return {
      id: prepared.file.id,
      status: prepared.file.status,
      replayed: true,
    };
  const f = prepared.file,
    guard = await sessionPool.connect();
  try {
    // This session lock spans bounded storage IO. Expiry maintenance uses try-lock
    // on the same key and cannot remove a known live upload.
    await guard.query(
      "select pg_advisory_lock(hashtextextended('case-file-upload:'||$1,0))",
      [f.id],
    );
    await store.put(f.storage_path, bytes, input.mime);
    await transaction(async (db) => {
      const { b, c } = await caseAccess(db, caseId, actor, true);
      await uploadAuthority(db, b, c, actor, input.request_id);
      const current = await one(
        db,
        "select *,upload_expires_at>clock_timestamp() live from private.case_files where id=$1 for update",
        [f.id],
      );
      ensure(
        current?.status === "uploading" && current.live,
        409,
        "This file upload is no longer current.",
      );
      const changed = await one(
        db,
        "update private.case_files set status='queued',uploaded_at=clock_timestamp(),revision=revision+1 where id=$1 returning *",
        [f.id],
      );
      await touchCaseFiles(db, caseId);
      await emitCaseFile(db, changed, "dispute.file_received", actor.id);
      await audit(db, actor.id, "case.file_received", caseId, {
        file_id: f.id,
      });
    });
    return { id: f.id, status: "queued", replayed: false };
  } catch (error) {
    await transaction(async (db) => {
      await db.query("select id from public.cases where id=$1 for update", [
        caseId,
      ]);
      const failed = await one(
        db,
        "update private.case_files set status='failed',revision=revision+1,error_code='upload_not_completed' where id=$1 and status='uploading' returning *",
        [f.id],
      );
      if (
        failed ||
        !(await one(db, "select id from private.case_files where id=$1", [
          f.id,
        ]))
      )
        await queueCaseFileRemoval(db, f.storage_path);
      if (failed) {
        await touchCaseFiles(db, caseId);
        await emitCaseFile(db, failed, "dispute.file_failed", actor.id);
      }
    });
    if (error instanceof AppError) throw error;
    throw new AppError(
      503,
      "The supporting file could not be stored. Refresh its status before trying again.",
    );
  } finally {
    try {
      await guard.query(
        "select pg_advisory_unlock(hashtextextended('case-file-upload:'||$1,0))",
        [f.id],
      );
    } finally {
      guard.release(true);
    }
  }
}
export async function caseFilesView(
  db: DB,
  caseId: string,
  actor: User,
  page = 1,
) {
  const { b, c } = await caseAccess(db, caseId, actor);
  const staff = administratorSession(actor);
  const list = await rows(
    db,
    `select ${projection},case when $3 then (select full_name from public.profiles where id=owner_id) else null end owner_name from private.case_files where case_id=$1 and ($3 or owner_id=$2) order by created_at desc,id desc limit 21 offset $4`,
    [caseId, actor.id, !!staff, (page - 1) * 20],
  );
  const current = (await parties(db, b)).includes(actor.id);
  return {
    case_id: caseId,
    review_version: c.review_version,
    case_status: c.status,
    is_admin: !!staff,
    can_add_report_file:
      current &&
      c.reporter_id === actor.id &&
      c.status !== "resolved" &&
      b.status === "disputed",
    files: list.slice(0, 20),
    page,
    has_more: list.length > 20,
    max_file_bytes: 10485760,
    max_active_files: 5,
    upload_requests:
      current && c.status !== "resolved" && b.status === "disputed"
        ? await rows(
            db,
            "select id,question from private.case_evidence_requests where case_id=$1 and respondent_id=$2 and status='awaiting' order by created_at,id",
            [caseId, actor.id],
          )
        : [],
  };
}
async function readCaseFile(
  db: DB,
  caseId: string,
  fileId: string,
  actor: User,
) {
  await caseAccess(db, caseId, actor);
  const f = await one(
    db,
    "select * from private.case_files where id=$1 and case_id=$2",
    [fileId, caseId],
  );
  ensure(
    f && (f.owner_id === actor.id || administratorSession(actor)),
    404,
    "Supporting file not found.",
  );
  ensure(
    f.status === "clean",
    409,
    "This file is not available until its safety check passes.",
  );
  return f;
}
export function caseFileRoutes(app: Express) {
  app.get("/api/v1/cases/:id/files", async (req, res) => {
    res.json(
      await caseFilesView(
        pool,
        uuid.parse(req.params.id),
        user(req),
        z.coerce
          .number()
          .int()
          .min(1)
          .max(10000)
          .parse(req.query.page || 1),
      ),
    );
  });
  app.post("/api/v1/cases/:id/files", async (req, res) => {
    const result = await uploadCaseFile(
      user(req),
      uuid.parse(req.params.id),
      caseFileInput.parse(req.body),
    );
    res.status(result.replayed ? 200 : 201).json(result);
  });
  app.get("/api/v1/cases/:id/files/:fileId/download", async (req, res) => {
    const actor = user(req),
      id = uuid.parse(req.params.id),
      fileId = uuid.parse(req.params.fileId),
      f = await readCaseFile(pool, id, fileId, actor);
    const bytes = await caseFileStore.get(f.storage_path);
    ensure(
      bytes.length === f.size_bytes && caseFileHash(bytes) === f.sha256,
      409,
      "The stored file failed its integrity check.",
    );
    const live = await one(
      pool,
      "select is_admin from public.profiles where id=$1 and account_state='active' and verification_status<>'suspended'",
      [actor.id],
    );
    ensure(live, 403, "Account access changed.");
    const token =
      req.headers.authorization?.replace(/^Bearer /, "") ||
      req.cookies?.ps_access;
    const claims = token && (await activeSession(token, actor.id));
    ensure(claims, 401, "Please sign in again.");
    const current = await readCaseFile(pool, id, fileId, {
      ...actor,
      is_admin: !!live.is_admin && actor.is_admin,
      admin_password_verified:
        !!claims.password_verified &&
        (await liveWorkspaceSession(pool, claims.session_id, actor.id)),
      mfa_verified: !!claims.mfa_verified,
    });
    ensure(
      current.revision === f.revision,
      409,
      "File review changed. Refresh before downloading.",
    );
    await audit(pool, actor.id, "case.file_downloaded", id, {
      file_id: fileId,
    });
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="case-evidence-${fileId}.${f.mime === "application/pdf" ? "pdf" : f.mime === "image/png" ? "png" : "jpg"}"`,
    );
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.send(bytes);
  });
  app.post("/api/v1/admin/cases/:id/files/:fileId/retry", async (req, res) => {
    const actor = admin(req),
      id = uuid.parse(req.params.id),
      fileId = uuid.parse(req.params.fileId),
      v = z
        .object({
          revision: z.number().int().positive(),
          reason: z.string().trim().min(10).max(1000),
        })
        .strict()
        .parse(req.body);
    await transaction(async (db) => {
      const { c } = await caseAccess(db, id, actor, true);
      ensure(c.status !== "resolved", 409, "This case is already resolved.");
      const f = await one(
        db,
        "select * from private.case_files where id=$1 and case_id=$2 for update",
        [fileId, id],
      );
      ensure(
        f &&
          f.status === "failed" &&
          f.uploaded_at &&
          f.revision === v.revision,
        409,
        "Only the current failed safety check can be retried. Upload failures need a new file.",
      );
      const changed = await one(
        db,
        "update private.case_files set status='queued',revision=revision+1,scan_attempts=0,error_code=null,next_scan_at=clock_timestamp() where id=$1 returning *",
        [fileId],
      );
      await touchCaseFiles(db, id);
      await emitCaseFile(db, changed, "dispute.file_retry_requested", actor.id);
      await audit(db, actor.id, "case.file_retry_requested", id, {
        file_id: fileId,
        reason: v.reason,
      });
    });
    res.json({ queued: true });
  });
}
export async function caseFileContext(db: DB, event: any, recipient: string) {
  if (
    !caseFileEvents.has(event.event_type) ||
    !uuid.safeParse(event.metadata?.file_id).success ||
    !event.recipient_ids?.includes(recipient)
  )
    return null;
  const f = await one(
    db,
    "select f.*,c.status case_status,c.booking_id from private.case_files f join public.cases c on c.id=f.case_id where f.id=$1 and f.case_id=$2",
    [event.metadata.file_id, event.resource_id],
  );
  const receipt = [
    "dispute.file_received",
    "dispute.file_retry_requested",
  ].includes(event.event_type);
  const eventRevision = event.metadata.file_revision;
  if (
    !f ||
    f.case_status === "resolved" ||
    !Number.isInteger(eventRevision) ||
    eventRevision < 2 ||
    (receipt
      ? !f.uploaded_at || f.revision < eventRevision
      : f.revision !== eventRevision)
  )
    return null;
  const expected: Record<string, string[]> = {
    "dispute.file_received": ["queued", "scanning"],
    "dispute.file_ready": ["clean"],
    "dispute.file_blocked": ["blocked"],
    "dispute.file_failed": ["failed"],
    "dispute.file_retry_requested": ["queued", "scanning"],
  };
  if (!receipt && !expected[event.event_type].includes(f.status)) return null;
  const p = await one(
    db,
    "select is_admin from public.profiles where id=$1 and account_state='active' and verification_status<>'suspended'",
    [recipient],
  );
  if (!p) return null;
  const b = await one(db, "select * from public.bookings where id=$1", [
    f.booking_id,
  ]);
  if (!b || b.status !== "disputed") return null;
  if (recipient !== f.owner_id && !p.is_admin) return null;
  if (recipient === f.owner_id && !(await parties(db, b)).includes(recipient))
    return null;
  const bodies: Record<string, string> = {
    "dispute.file_received":
      "Your private supporting file was received. Open the booking case for its current safety-check status and download availability.",
    "dispute.file_ready":
      "A private supporting file passed its safety check and is available in the booking case. This does not verify its contents or decide the case.",
    "dispute.file_blocked":
      "A private supporting file did not pass its safety check and cannot be downloaded. Open the booking case for its current status.",
    "dispute.file_failed":
      "A private supporting file could not be processed. Open the booking case for its current status and available next steps.",
    "dispute.file_retry_requested":
      "Support requested another safety check for a private supporting file. Open the booking case for the current result and download availability.",
  };
  return { href: `/bookings/${f.booking_id}`, body: bodies[event.event_type] };
}
