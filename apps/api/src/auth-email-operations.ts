import type { Express } from "express";
import { z } from "zod";
import { admin } from "./auth.ts";
import { pool, one, transaction, ensure, type DB } from "./db.ts";
import {
  observeIncident,
  remindIncident,
  incidentPolicy,
} from "./operational-incidents.ts";

const command = z
  .object({
    request_id: z.uuid(),
    action: z.enum(["expedite", "close"]),
    expected_revision: z.number().int().positive(),
    reason: z.string().trim().min(10).max(1000),
  })
  .strict();

export async function reviewAuthEmail(
  db: DB,
  id: string,
  actor: string,
  session: string | undefined,
  input: unknown,
) {
  const v = command.parse(input);
  try {
    const row = await one(
      db,
      "select private.review_auth_email($1,$2,$3,$4,$5,$6,$7) result",
      [
        z.uuid().parse(id),
        actor,
        session ?? null,
        v.request_id,
        v.action,
        v.expected_revision,
        v.reason,
      ],
    );
    return {
      ...row.result,
      message:
        row.result.outcome === "closed"
          ? "Review closed without resending. Delivery is not confirmed; the member can request a fresh code after the cause is resolved."
          : "The email group is due for another worker check. Attempts and expiry are unchanged; capacity and credential checks still apply.",
    };
  } catch (e: any) {
    if (e.code === "42501")
      ensure(false, 403, "Current MFA administrator access is required.");
    if (e.code === "P0002") ensure(false, 404, "Auth email not found.");
    if (e.code === "23514")
      ensure(
        false,
        409,
        "This email or request reference changed, or the action is no longer eligible. Refresh the queue before reviewing.",
      );
    throw e;
  }
}

// Explicit projection: never return recipients, codes, token/binding/request
// digests, ciphertext, key IDs, provider IDs/scopes or bearer/attempt tokens.
export const authEmailQueueSQL = `select d.id,d.job_id,j.action,d.ordinal,d.status,d.attempts,d.error_code,d.invalidated_reason,d.feedback_status,d.feedback_at,
 j.provider,j.created_at,j.expires_at,j.next_attempt_at,j.lease_expires_at,d.send_started_at,d.ops_closed_at,
 j.ops_revision revision,j.ops_expedite_count expedite_count,
 (d.status='queued' and d.attempts<6 and d.invalidated_at is null and j.claim_token is null
 and j.expires_at>clock_timestamp() and j.next_attempt_at>clock_timestamp() and j.ops_expedite_count<2) can_expedite,
 j.created_at queue_time,concat(d.id,' ',j.id,' ',j.action,' ',d.status,' ',d.error_code) search_text
 from private.auth_email_deliveries d join private.auth_email_jobs j on j.id=d.job_id`;

export async function observeAuthEmail(db: DB, jobId: string | null = null) {
  const source = `auth-email:${jobId ?? "local"}`;
  await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
    `auth-email-monitor:${source}`,
  ]);
  const sample = await one(
    db,
    `with q as not materialized(${authEmailQueueSQL}) select
    exists(select 1 from q where ($1::uuid is null or job_id=$1) and (status in('failed','ambiguous') or feedback_status in('bounced','complained','rejected','review')) and ops_closed_at is null) blocked,
    exists(select 1 from q where ($1::uuid is null or job_id=$1) and ((status='queued' and expires_at>clock_timestamp() and next_attempt_at<clock_timestamp()-$2*interval '1 second') or(status='sending' and lease_expires_at<clock_timestamp()-$2*interval '1 second'))) lag`,
    [jobId, incidentPolicy.queueLagSeconds],
  );
  const result: string[] = [];
  for (const [kind, failing] of [
    ["ops.queue_lag", sample.lag],
    ["ops.email_blocked", sample.blocked],
  ] as const) {
    const rev = await one(
      db,
      "select nextval('private.operational_observation_revision') n",
    );
    const row = await observeIncident(db, {
      kind,
      sourceKey: source,
      component: "auth_email",
      revision: Number(rev.n),
      failing,
    });
    if (row) {
      await remindIncident(db, row.id);
      result.push(row.id);
    }
  }
  return result;
}
export const monitorAuthEmail = (id: string | null = null) =>
  transaction((db) => observeAuthEmail(db, id));

export function authEmailOperationRoutes(app: Express) {
  app.post("/api/v1/admin/auth-email/:id", async (req, res) => {
    const u = admin(req);
    res.setHeader("Cache-Control", "no-store");
    res.json(
      await reviewAuthEmail(
        pool,
        z.uuid().parse(req.params.id),
        u.id,
        req.authSessionId,
        req.body,
      ),
    );
  });
}
