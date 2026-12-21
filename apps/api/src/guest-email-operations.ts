import { createHash } from "node:crypto";
import { z } from "zod";
import type { Express } from "express";
import { admin, type User } from "./auth.ts";
import { pool, one, transaction, ensure, type DB } from "./db.ts";
import { currentAdmin } from "./support-cases.ts";
import { audit } from "./events.ts";
import {
  findLocalCapture,
  type EmailSnapshot,
  type CaptureEvidence,
} from "./email-evidence.ts";
import { guestUpdateContext } from "./guest-support-updates.ts";
import {
  observeIncident,
  remindIncident,
  incidentPolicy,
} from "./operational-incidents.ts";
export const guestMailKind = z.enum(["verification", "update"]);
type Kind = z.infer<typeof guestMailKind>;
const spec = {
  verification: {
    table: "private.guest_support_challenges",
    status: "mail_status",
    attempts: "mail_attempts",
    started: "send_started_at",
  },
  update: {
    table: "private.guest_support_deliveries",
    status: "status",
    attempts: "attempts",
    started: "smtp_started_at",
  },
} as const;
const command = z
  .object({
    request_id: z.uuid(),
    action: z.enum(["reconcile", "retry", "close"]),
    expected_revision: z.number().int().positive().max(2147483646),
    reason: z.string().trim().min(10).max(1000),
  })
  .strict();
const feedback = {
  matched:
    "Exact local capture confirmed. This confirms local mail capture only.",
  not_found:
    "No exact local capture found. Delivery stays held; nothing was resent.",
  mismatch: "Capture does not match this attempt. Delivery stays held.",
  multiple: "Multiple matching captures need review. Delivery stays held.",
  unavailable:
    "Local capture is unavailable. Delivery stays held; refresh and try again.",
  legacy: "This attempt has no complete snapshot. Delivery stays held.",
  retried:
    "A bounded retry was queued. The worker will recheck eligibility before sending.",
  closed: "Review closed without resending. This does not confirm delivery.",
};
async function read(db: DB, kind: Kind, id: string, lock = false) {
  return kind === "verification"
    ? one(
        db,
        `select q.*,q.mail_status status,c.email smtp_recipient,q.contact_id case_id from private.guest_support_challenges q join private.support_contacts c on c.id=q.contact_id where q.id=$1 ${lock ? "for update of q" : ""}`,
        [id],
      )
    : one(
        db,
        `select * from private.guest_support_deliveries where id=$1 ${lock ? "for update" : ""}`,
        [id],
      );
}
function sameSnapshot(a: any, b: any) {
  return (
    a.smtp_message_id === b.smtp_message_id &&
    a.smtp_recipient === b.smtp_recipient &&
    a.smtp_content_hash === b.smtp_content_hash
  );
}
export async function guestMailOperation(
  kind: Kind,
  id: string,
  u: User,
  input: unknown,
  lookup: (s: EmailSnapshot) => Promise<CaptureEvidence> = findLocalCapture,
) {
  const v = command.parse(input),
    cfg = spec[kind];
  const hash = createHash("sha256")
    .update(
      JSON.stringify([kind, id, u.id, v.action, v.expected_revision, v.reason]),
    )
    .digest("hex");
  await currentAdmin(pool, u);
  const snapshot = await read(pool, kind, id);
  ensure(snapshot, 404, "Guest email not found.");
  // External read is outside transaction; exact attempt and current staff authority are rechecked after it.
  let evidence: CaptureEvidence | { outcome: "legacy" } = { outcome: "legacy" };
  if (
    v.action === "reconcile" &&
    snapshot.status === "ambiguous" &&
    snapshot.ops_revision === v.expected_revision &&
    !snapshot.ops_closed_at &&
    snapshot.smtp_message_id &&
    snapshot.smtp_recipient &&
    snapshot.smtp_content_hash
  ) {
    try {
      evidence = await lookup(snapshot);
    } catch {
      evidence = { outcome: "unavailable" };
    }
  }
  return transaction(async (db) => {
    // Same ordering as guest replies: case before delivery and staff authority.
    await one(
      db,
      "select id from private.support_cases where id=$1 for share",
      [snapshot.case_id],
    );
    const d = await read(db, kind, id, true);
    ensure(d, 404, "Guest email not found.");
    await one(db, "select id from public.profiles where id=$1 for share", [
      u.id,
    ]);
    await currentAdmin(db, u);
    await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
      `guest-mail-op:${v.request_id}`,
    ]);
    const prior = await one(
      db,
      "select request_hash,outcome from private.guest_mail_operations where request_id=$1",
      [v.request_id],
    );
    if (prior) {
      ensure(
        prior.request_hash === hash,
        409,
        "This recovery command changed. Refresh before trying again.",
      );
      return {
        outcome: prior.outcome,
        message: feedback[prior.outcome as keyof typeof feedback],
        replayed: true,
      };
    }
    ensure(
      d.ops_revision === v.expected_revision && !d.ops_closed_at,
      409,
      "This delivery changed. Refresh before reviewing it.",
    );
    let outcome: keyof typeof feedback;
    if (v.action === "reconcile") {
      ensure(
        d.status === "ambiguous",
        409,
        "Only uncertain delivery can be reconciled.",
      );
      ensure(
        sameSnapshot(d, snapshot),
        409,
        "Delivery evidence changed. Refresh before reviewing it.",
      );
      outcome = evidence.outcome;
      if (evidence.outcome === "matched")
        await db.query(
          `update ${cfg.table} set ${cfg.status}='accepted',ops_capture_id=$2,ops_reconciled_at=clock_timestamp(),claim_token=null,lease_expires_at=null where id=$1`,
          [id, evidence.capture_id],
        );
    } else if (v.action === "retry") {
      ensure(
        d.status === "failed",
        409,
        "Only definitively failed delivery may retry. Uncertain delivery must be reconciled or closed without resending.",
      );
      ensure(
        d.ops_retry_count < 2,
        409,
        "Manual retry limit reached. Close this review and investigate the cause.",
      );
      const eligible =
        kind === "update"
          ? await guestUpdateContext(db, id)
          : await one(
              db,
              `select 1 from private.guest_support_challenges q join private.support_contacts c on c.id=q.contact_id where q.id=$1 and q.expires_at>clock_timestamp() and q.verified_at is null and q.revoked_at is null and q.failed_attempts<5 and not exists(select 1 from private.email_suppressions s where lower(s.email)=c.email)`,
              [id],
            );
      ensure(
        eligible,
        409,
        "This email is no longer eligible. Close the review; the guest can request a new verification code if needed.",
      );
      await db.query(
        `update ${cfg.table} set ${cfg.status}='queued',${cfg.attempts}=0,ops_retry_count=ops_retry_count+1,next_attempt_at=clock_timestamp(),claim_token=null,lease_expires_at=null,${cfg.started}=null,smtp_message_id=null,smtp_content_hash=null ${kind === "update" ? ",smtp_recipient=null" : ""} where id=$1`,
        [id],
      );
      outcome = "retried";
    } else {
      ensure(
        ["failed", "ambiguous"].includes(d.status),
        409,
        "Only failed or uncertain delivery can have its review closed.",
      );
      await db.query(
        `update ${cfg.table} set ops_closed_at=clock_timestamp(),ops_closed_by=$2 where id=$1`,
        [id, u.id],
      );
      outcome = "closed";
    }
    await db.query(
      "insert into private.guest_mail_operations(request_id,kind,delivery_id,actor_id,request_hash,action,reason,outcome) values($1,$2,$3,$4,$5,$6,$7,$8)",
      [v.request_id, kind, id, u.id, hash, v.action, v.reason, outcome],
    );
    await audit(db, u.id, "guest_email.reviewed", id, {
      kind,
      action: v.action,
      outcome,
      request_id: v.request_id,
      revision: v.expected_revision,
    });
    return { outcome, message: feedback[outcome], replayed: false };
  });
}
// Fixed safe projection: no addresses, codes, message text, provider payload or bearer/attempt snapshots.
export const guestEmailQueueSQL = `select 'verification:'||q.id::text id,q.id delivery_id,'verification'::text kind,q.contact_id case_id,q.mail_status status,q.mail_attempts attempts,q.ops_revision revision,q.ops_retry_count retry_count,q.created_at,q.expires_at,q.next_attempt_at,q.lease_expires_at,q.ops_closed_at,q.ops_reconciled_at,
 (q.smtp_message_id is not null and q.smtp_content_hash is not null) has_snapshot,
 q.created_at queue_time,concat(q.id,' ',q.contact_id,' verification ',q.mail_status) search_text
 from private.guest_support_challenges q where q.contact_id is not null
 union all
 select 'update:'||d.id::text,d.id,'update',d.case_id,d.status,d.attempts,d.ops_revision,d.ops_retry_count,d.created_at,d.expires_at,d.next_attempt_at,d.lease_expires_at,d.ops_closed_at,d.ops_reconciled_at,
 (d.smtp_message_id is not null and d.smtp_recipient is not null and d.smtp_content_hash is not null),d.created_at,concat(d.id,' ',d.case_id,' update ',d.status)
 from private.guest_support_deliveries d`;
export async function observeGuestEmail(
  db: DB,
  contactId: string | null = null,
) {
  const source = `guest-email:${contactId ?? "local"}`;
  await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
    `guest-mail-monitor:${source}`,
  ]);
  const sample = await one(
    db,
    `with q as not materialized(${guestEmailQueueSQL}) select
  exists(select 1 from q where ($1::uuid is null or case_id=$1) and status in('failed','ambiguous') and ops_closed_at is null) blocked,
  exists(select 1 from q where ($1::uuid is null or case_id=$1) and ((status='queued' and expires_at>clock_timestamp() and next_attempt_at<clock_timestamp()-$2*interval '1 second') or(status='sending' and lease_expires_at<clock_timestamp()-$2*interval '1 second'))) lag`,
    [contactId, incidentPolicy.queueLagSeconds],
  );
  const result = [];
  for (const [kind, failing] of [
    ["ops.queue_lag", sample.lag],
    ["ops.email_blocked", sample.blocked],
  ] as const) {
    const revision = Number(
      (
        await one(
          db,
          "select nextval('private.operational_observation_revision') n",
        )
      ).n,
    );
    const row = await observeIncident(db, {
      kind,
      sourceKey: source,
      component: "guest_email",
      revision,
      failing,
    });
    if (row) {
      await remindIncident(db, row.id);
      result.push(row.id);
    }
  }
  return result;
}
export async function monitorGuestEmail(contactId: string | null = null) {
  return transaction((db) => observeGuestEmail(db, contactId));
}
export function guestEmailOperationRoutes(app: Express) {
  app.post("/api/v1/admin/guest-email/:kind/:id", async (req, res) => {
    const u = admin(req),
      kind = guestMailKind.parse(req.params.kind),
      id = z.uuid().parse(req.params.id);
    res.json(await guestMailOperation(kind, id, u, req.body));
  });
}
