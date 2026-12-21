import type { Express } from "express";
import { z } from "zod";
import { admin } from "./auth.ts";
import { one, transaction, ensure, type DB } from "./db.ts";
import { uuid } from "./domain.ts";
import { emit, audit, admins } from "./events.ts";

export const cleanupEvents = new Set([
  "ops.media_cleanup_failed",
  "ops.media_cleanup_retried",
  "ops.media_cleanup_recovered",
]);
export async function emitCleanup(
  db: DB,
  row: any,
  type: string,
  actor: string | null = null,
) {
  await emit(db, type, "operations", row.id, actor, await admins(db), {
    cleanup_cycle: row.cycle,
  });
}
export async function cleanupContext(db: DB, event: any, recipient: string) {
  if (
    !cleanupEvents.has(event.event_type) ||
    !uuid.safeParse(event.resource_id).success ||
    !event.recipient_ids?.includes(recipient) ||
    !Number.isInteger(event.metadata?.cleanup_cycle)
  )
    return null;
  const row = await one(
    db,
    "select status,cycle,incident_open from private.case_file_cleanup where id=$1",
    [event.resource_id],
  );
  if (!row || row.cycle !== event.metadata.cleanup_cycle) return null;
  if (
    event.event_type === "ops.media_cleanup_failed" &&
    (!row.incident_open || row.status !== "failed")
  )
    return null;
  if (event.event_type === "ops.media_cleanup_recovered" && row.incident_open)
    return null;
  if (
    !(await one(
      db,
      "select 1 from public.profiles where id=$1 and is_admin and account_state='active' and verification_status<>'suspended'",
      [recipient],
    ))
  )
    return null;
  const bodies: Record<string, string> = {
    "ops.media_cleanup_failed":
      "A private file cleanup exhausted its automatic attempts. Review its current status in the administrator cleanup queue.",
    "ops.media_cleanup_retried":
      "An administrator requested another private file cleanup attempt. Open the cleanup queue for the current result.",
    "ops.media_cleanup_recovered":
      "A previously failing private file cleanup completed. Its removal will continue to be checked automatically.",
  };
  return { href: "/admin?tab=file_cleanup", body: bodies[event.event_type] };
}
export function caseCleanupRoutes(app: Express) {
  app.post("/api/v1/admin/file-cleanup/:id/retry", async (req, res) => {
    const actor = admin(req),
      id = uuid.parse(req.params.id);
    const v = z
      .object({
        revision: z.number().int().positive(),
        reason: z.string().trim().min(10).max(1000),
      })
      .strict()
      .parse(req.body);
    await transaction(async (db) => {
      const row = await one(
        db,
        "select * from private.case_file_cleanup where id=$1 for update",
        [id],
      );
      ensure(row, 404, "Cleanup record not found.");
      ensure(
        row.status === "failed" && row.revision === v.revision,
        409,
        "Only the current failed cleanup can be retried. Refresh this queue.",
      );
      ensure(
        !(await one(
          db,
          "select 1 from private.case_files where storage_path=$1 and (status<>'failed' or uploaded_at is not null)",
          [row.storage_path],
        )),
        409,
        "This file is still retained as case evidence and cannot be removed.",
      );
      const changed = await one(
        db,
        "update private.case_file_cleanup set status='queued',revision=revision+1,cycle=cycle+1,attempts=0,claim_token=null,lease_expires_at=null,error_code=null,next_attempt_at=clock_timestamp() where id=$1 returning *",
        [id],
      );
      await audit(db, actor.id, "case.file_cleanup_retried", id, {
        reason: v.reason,
        cycle: changed.cycle,
      });
      await emitCleanup(db, changed, "ops.media_cleanup_retried", actor.id);
    });
    res.json({ queued: true });
  });
}
