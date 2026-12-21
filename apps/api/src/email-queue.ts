import { isOperationsAlert } from "./operations-alerts.ts";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { one, transaction, type DB } from "./db.ts";
import {
  admins,
  emit,
  claimLockedEmail,
  deliverClaimedEmail,
} from "./events.ts";
import type { EmailQueueSource } from "./email-queue-source.ts";
export type EmailPublicationClaim = {
  id: string;
  delivery_id: string;
  claim_token: string;
  attempts: number;
};
const pointer = z
  .object({
    kind: z.literal("pitchside.email.v1"),
    deliveryId: z.uuid(),
    publicationId: z.uuid(),
  })
  .strict();
export function emailPublicationBody(p: EmailPublicationClaim) {
  return JSON.stringify({
    kind: "pitchside.email.v1",
    deliveryId: p.delivery_id,
    publicationId: p.id,
  });
}
async function holdPublication(db: DB, e: any, p: any) {
  await db.query(
    "update private.email_publications set status='held',claim_token=null,lease_expires_at=null,error='EMAIL_QUEUE_PUBLISH_FAILED' where id=$1",
    [p.id],
  );
  await db.query(
    "update private.deliveries set status='failed',error='EMAIL_QUEUE_PUBLISH_FAILED' where id=$1",
    [e.id],
  );
  const source = await one(
    db,
    "select o.event_type from private.deliveries d left join public.notifications n on n.id=d.notification_id join private.outbox o on o.id=coalesce(n.event_id,d.invitation_event_id) where d.id=$1",
    [e.id],
  );
  if (source && !isOperationsAlert(source.event_type))
    await emit(
      db,
      "ops.delivery_dead_letter",
      "operations",
      e.id,
      null,
      await admins(db),
      { stage: "email_queue_publication" },
    );
}
// Locks follow delivery -> publication throughout. Network IO never holds DB locks.
export async function claimEmailPublication(
  source: EmailQueueSource,
  deliveryId?: string,
): Promise<EmailPublicationClaim | null> {
  return transaction(async (db) => {
    const e = await one(
      db,
      `select e.* from private.deliveries e
   left join private.email_publications p on p.delivery_id=e.id and p.delivery_attempt=e.attempts
   where e.channel='email' and e.status='queued' and e.attempts-e.email_capacity_deferrals<6 and e.next_attempt_at<=clock_timestamp()
   and (e.email_queue_scope is null or e.email_queue_scope=$1) and (e.email_provider is null or (e.email_provider='ses' and e.email_provider_scope=$3)) and ($2::uuid is null or e.id=$2)
   and ($4::text is null or exists(select 1 from private.outbox o where o.id=coalesce(e.invitation_event_id,(select n.event_id from public.notifications n where n.id=e.notification_id)) and private.notification_work_class(o.event_type)=$4))
   and (p.id is null or (p.status='pending' and p.next_attempt_at<=clock_timestamp()) or (p.status='publishing' and p.lease_expires_at<=clock_timestamp()))
   order by e.created_at,e.id for update of e skip locked limit 1`,
      [
        source.scope,
        deliveryId || null,
        source.providerScope,
        source.workClass ?? null,
      ],
    );
    if (!e) return null;
    await db.query(
      "update private.deliveries set email_queue_scope=$2,email_provider='ses',email_provider_scope=$3 where id=$1 and email_queue_scope is null",
      [e.id, source.scope, source.providerScope],
    );
    await db.query(
      "insert into private.email_publications(delivery_id,queue_scope,delivery_attempt) values($1,$2,$3) on conflict do nothing",
      [e.id, source.scope, e.attempts],
    );
    const p = await one(
      db,
      "select * from private.email_publications where delivery_id=$1 and delivery_attempt=$2 for update",
      [e.id, e.attempts],
    );
    if (p.attempts >= 6) {
      await holdPublication(db, e, p);
      return null;
    }
    return (await one<EmailPublicationClaim>(
      db,
      "update private.email_publications set status='publishing',attempts=attempts+1,claim_token=$2,lease_expires_at=clock_timestamp()+interval '60 seconds',error=null where id=$1 returning id,delivery_id,claim_token,attempts",
      [p.id, randomUUID()],
    ))!;
  });
}
export async function startEmailPublication(
  s: EmailQueueSource,
  c: EmailPublicationClaim,
) {
  return transaction(async (db) => {
    const e = await one(
      db,
      "select * from private.deliveries where id=$1 for update",
      [c.delivery_id],
    );
    if (!e || e.status !== "queued" || e.email_queue_scope !== s.scope)
      return false;
    return !!(await one(
      db,
      `update private.email_publications set send_started_at=coalesce(send_started_at,clock_timestamp()),started_claim_token=$4 where id=$1 and delivery_id=$2 and queue_scope=$3 and claim_token=$4 and status='publishing' and lease_expires_at>clock_timestamp() and started_claim_token is distinct from $4 and delivery_attempt=$5 returning id`,
      [c.id, e.id, s.scope, c.claim_token, e.attempts],
    ));
  });
}
export async function finishEmailPublication(
  s: EmailQueueSource,
  c: EmailPublicationClaim,
  providerId: string | null,
) {
  return transaction(async (db) => {
    const e = await one(
      db,
      "select * from private.deliveries where id=$1 for update",
      [c.delivery_id],
    );
    if (!e || e.status !== "queued" || e.email_queue_scope !== s.scope)
      return false;
    const p = await one(
      db,
      "select * from private.email_publications where id=$1 and delivery_id=$2 and queue_scope=$3 and claim_token=$4 and status='publishing' and lease_expires_at>clock_timestamp() and delivery_attempt=$5 for update",
      [c.id, e.id, s.scope, c.claim_token, e.attempts],
    );
    if (!p || (providerId && p.started_claim_token !== c.claim_token))
      return false;
    if (!providerId && p.attempts >= 6) {
      await holdPublication(db, e, p);
      return true;
    }
    await db.query(
      "update private.email_publications set status=$2,provider_id=coalesce($3,provider_id),claim_token=null,lease_expires_at=null,error=$4,next_attempt_at=clock_timestamp()+($5*interval '1 second') where id=$1",
      [
        p.id,
        providerId ? "published" : "pending",
        providerId,
        providerId ? null : "EMAIL_QUEUE_PUBLISH_RETRY",
        Math.min(3600, 30 * 2 ** (p.attempts - 1)),
      ],
    );
    if (providerId)
      await db.query(
        "update private.deliveries set error=null where id=$1 and error='EMAIL_QUEUE_PUBLISH_RETRY'",
        [e.id],
      );
    if (!providerId)
      await db.query(
        "update private.deliveries set error='EMAIL_QUEUE_PUBLISH_RETRY' where id=$1",
        [e.id],
      );
    return true;
  });
}
import type { EmailTransport } from "./email-transport.ts";
export type EmailQueueOutcome =
  "applied" | "duplicate" | "stale" | "held" | "busy" | "deferred" | "invalid";
// Called only by the source-verified internal worker, never an HTTP endpoint.
export async function consumeEmailPublication(
  s: EmailQueueSource,
  body: string,
  transport: EmailTransport,
): Promise<EmailQueueOutcome> {
  if (transport.kind !== "ses" || transport.scope !== s.providerScope)
    return "invalid";
  if (Buffer.byteLength(body) > 1024) return "invalid";
  let m: z.infer<typeof pointer>;
  try {
    m = pointer.parse(JSON.parse(body));
  } catch {
    return "invalid";
  }
  const acquired = await transaction(async (db) => {
    await db.query("set local statement_timeout='10s'");
    await db.query("set local lock_timeout='2s'");
    const d = await one(
      db,
      "select *,next_attempt_at<=clock_timestamp() due from private.deliveries where id=$1 for update skip locked",
      [m.deliveryId],
    );
    if (!d) return { outcome: "busy" as const };
    const p = await one(
      db,
      "select * from private.email_publications where id=$1 and delivery_id=$2 for update",
      [m.publicationId, d.id],
    );
    if (
      !p ||
      p.queue_scope !== s.scope ||
      d.email_queue_scope !== s.scope ||
      d.email_provider !== "ses" ||
      d.email_provider_scope !== s.providerScope ||
      !p.send_started_at
    )
      return { outcome: "invalid" as const };
    if (p.consumed_at) return { outcome: "duplicate" as const };
    if (
      s.workClass &&
      !(await one(
        db,
        `select 1 from private.outbox o where o.id=coalesce($1::uuid,(select n.event_id from public.notifications n where n.id=$2)) and private.notification_work_class(o.event_type)=$3`,
        [d.invitation_event_id, d.notification_id, s.workClass],
      ))
    )
      return { outcome: "invalid" as const };
    if (d.status === "sending") return { outcome: "busy" as const };
    // Once a publication claimed a delivery it can never start another send, even
    // after pre-send crash recovery or a retryable SES rejection.
    if (
      p.delivery_claim_token ||
      p.delivery_attempt !== d.attempts ||
      d.status !== "queued"
    ) {
      await consumeReceipt(db, p.id);
      return {
        outcome: (d.status === "ambiguous" || d.status === "failed"
          ? "held"
          : "stale") as EmailQueueOutcome,
      };
    }
    if (!d.due) return { outcome: "deferred" as const };
    const claim = await claimLockedEmail(db, d.id);
    await db.query(
      "update private.email_publications set delivery_claim_token=$2 where id=$1",
      [p.id, claim.claim_token],
    );
    return { claim };
  });
  if ("outcome" in acquired) return acquired.outcome!;
  // Commit ownership before external IO. A crash here is recovered by the same
  // delivery lease recovery used by Mailpit; post-boundary crashes are ambiguous.
  await deliverClaimedEmail(acquired.claim, transport);
  return transaction(async (db) => {
    const d = await one(
      db,
      "select status from private.deliveries where id=$1 for update",
      [m.deliveryId],
    );
    if (!d || d.status === "sending") return "busy";
    const p = await one(
      db,
      "select * from private.email_publications where id=$1 for update",
      [m.publicationId],
    );
    if (!p || p.delivery_claim_token !== acquired.claim.claim_token)
      return "invalid";
    if (p.consumed_at) return "duplicate";
    await consumeReceipt(db, p.id);
    return "applied";
  });
}
async function consumeReceipt(db: DB, id: string) {
  await db.query(
    "update private.email_publications set status='consumed',consumed_at=clock_timestamp(),claim_token=null,lease_expires_at=null where id=$1",
    [id],
  );
}
