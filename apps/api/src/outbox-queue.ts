import { isOperationsAlert } from "./operations-alerts.ts";
import { notificationWorkClass } from "./notification-work-class.ts";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { one, transaction, type DB } from "./db.ts";
import { admins, emit, fanoutEventBatch } from "./events.ts";
import type { OutboxQueueSource } from "./outbox-queue-source.ts";
export type PublicationClaim = {
  id: string;
  event_id: string;
  claim_token: string;
  attempts: number;
};
const pointer = z
  .object({
    kind: z.literal("pitchside.outbox.v1"),
    eventId: z.uuid(),
    publicationId: z.uuid(),
  })
  .strict();
export function publicationBody(p: PublicationClaim) {
  return JSON.stringify({
    kind: "pitchside.outbox.v1",
    eventId: p.event_id,
    publicationId: p.id,
  });
}
async function holdPublication(db: DB, e: any, p: any) {
  await db.query(
    "update private.outbox_publications set status='held',claim_token=null,lease_expires_at=null,error='QUEUE_PUBLISH_FAILED' where id=$1",
    [p.id],
  );
  await db.query(
    "update private.outbox set error='QUEUE_PUBLISH_FAILED',dead_lettered_at=clock_timestamp() where id=$1",
    [e.id],
  );
  if (!isOperationsAlert(e.event_type))
    await emit(
      db,
      "ops.delivery_dead_letter",
      "operations",
      e.id,
      null,
      await admins(db),
      { stage: "queue_publication" },
    );
}
// Locks follow outbox -> publication throughout. Queue IO never holds DB locks.
export async function claimOutboxPublication(
  source: OutboxQueueSource,
  eventId?: string,
): Promise<PublicationClaim | null> {
  return transaction(async (db) => {
    const e = await one(
      db,
      `select e.* from private.outbox e
   left join private.outbox_publications p on p.event_id=e.id and p.replay_count=e.replay_count and p.fanout_attempt=e.attempts
   where e.processed_at is null and e.dead_lettered_at is null and e.next_attempt_at<=clock_timestamp()
   and (e.queue_scope is null or e.queue_scope=$1) and ($2::uuid is null or e.id=$2)
   and ($3::text is null or private.notification_work_class(e.event_type)=$3)
   and (p.id is null or (p.status='pending' and p.next_attempt_at<=clock_timestamp()) or (p.status='publishing' and p.lease_expires_at<=clock_timestamp()))
   order by coalesce(e.fanout_updated_at,e.created_at),e.id for update of e skip locked limit 1`,
      [source.scope, eventId || null, source.workClass ?? null],
    );
    if (!e) return null;
    await db.query(
      "update private.outbox set queue_scope=$2 where id=$1 and queue_scope is null",
      [e.id, source.scope],
    );
    await db.query(
      "insert into private.outbox_publications(event_id,queue_scope,replay_count,fanout_attempt) values($1,$2,$3,$4) on conflict do nothing",
      [e.id, source.scope, e.replay_count, e.attempts],
    );
    const p = await one(
      db,
      "select * from private.outbox_publications where event_id=$1 and replay_count=$2 and fanout_attempt=$3 for update",
      [e.id, e.replay_count, e.attempts],
    );
    if (p.attempts >= 6) {
      await holdPublication(db, e, p);
      return null;
    }
    return (await one<PublicationClaim>(
      db,
      "update private.outbox_publications set status='publishing',attempts=attempts+1,claim_token=$2,lease_expires_at=clock_timestamp()+interval '60 seconds',error=null where id=$1 returning id,event_id,claim_token,attempts",
      [p.id, randomUUID()],
    ))!;
  });
}
export async function startOutboxPublication(
  s: OutboxQueueSource,
  c: PublicationClaim,
) {
  return transaction(async (db) => {
    const e = await one(
      db,
      "select * from private.outbox where id=$1 for update",
      [c.event_id],
    );
    if (!e || e.processed_at || e.dead_lettered_at || e.queue_scope !== s.scope)
      return false;
    return !!(await one(
      db,
      `update private.outbox_publications set send_started_at=coalesce(send_started_at,clock_timestamp()),started_claim_token=$4 where id=$1 and event_id=$2 and queue_scope=$3 and claim_token=$4 and status='publishing' and lease_expires_at>clock_timestamp() and started_claim_token is distinct from $4 and replay_count=$5 and fanout_attempt=$6 returning id`,
      [c.id, e.id, s.scope, c.claim_token, e.replay_count, e.attempts],
    ));
  });
}
export async function finishOutboxPublication(
  s: OutboxQueueSource,
  c: PublicationClaim,
  providerId: string | null,
) {
  return transaction(async (db) => {
    const e = await one(
      db,
      "select * from private.outbox where id=$1 for update",
      [c.event_id],
    );
    if (!e || e.processed_at || e.dead_lettered_at || e.queue_scope !== s.scope)
      return false;
    const p = await one(
      db,
      "select * from private.outbox_publications where id=$1 and event_id=$2 and queue_scope=$3 and claim_token=$4 and status='publishing' and lease_expires_at>clock_timestamp() and replay_count=$5 and fanout_attempt=$6 for update",
      [c.id, e.id, s.scope, c.claim_token, e.replay_count, e.attempts],
    );
    if (!p || (providerId && p.started_claim_token !== c.claim_token))
      return false;
    if (!providerId && p.attempts >= 6) {
      await holdPublication(db, e, p);
      return true;
    }
    await db.query(
      "update private.outbox_publications set status=$2,provider_id=coalesce($3,provider_id),claim_token=null,lease_expires_at=null,error=$4,next_attempt_at=clock_timestamp()+($5*interval '1 second') where id=$1",
      [
        p.id,
        providerId ? "published" : "pending",
        providerId,
        providerId ? null : "QUEUE_PUBLISH_RETRY",
        Math.min(3600, 30 * 2 ** (p.attempts - 1)),
      ],
    );
    if (providerId)
      await db.query(
        "update private.outbox set error=null where id=$1 and error='QUEUE_PUBLISH_RETRY'",
        [e.id],
      );
    if (!providerId)
      await db.query(
        "update private.outbox set error='QUEUE_PUBLISH_RETRY' where id=$1",
        [e.id],
      );
    return true;
  });
}
export type QueueConsumeOutcome =
  "applied" | "duplicate" | "stale" | "held" | "deferred" | "busy" | "invalid";
// Only called after SDK identity/source-policy validation. No browser endpoint.
export async function consumeOutboxPublication(
  s: OutboxQueueSource,
  body: string,
  emailQueue?: import("./email-queue-source.ts").EmailQueueSource,
): Promise<QueueConsumeOutcome> {
  if (Buffer.byteLength(body) > 1024) return "invalid";
  let m: z.infer<typeof pointer>;
  try {
    m = pointer.parse(JSON.parse(body));
  } catch {
    return "invalid";
  }
  return transaction(async (db) => {
    await db.query("set local statement_timeout='10s'");
    await db.query("set local lock_timeout='2s'");
    const e = await one(
      db,
      "select * from private.outbox where id=$1 for update skip locked",
      [m.eventId],
    );
    if (!e) return "busy"; // Missing/deleted and lock contention remain unacked for DLQ review.
    const p = await one(
      db,
      "select * from private.outbox_publications where id=$1 and event_id=$2 for update",
      [m.publicationId, e.id],
    );
    if (
      !p ||
      p.queue_scope !== s.scope ||
      e.queue_scope !== s.scope ||
      (s.workClass && notificationWorkClass(e.event_type) !== s.workClass) ||
      !p.send_started_at
    )
      return "invalid";
    if (p.consumed_at) return "duplicate";
    let outcome: QueueConsumeOutcome;
    if (p.replay_count !== e.replay_count || p.fanout_attempt !== e.attempts)
      outcome = "stale";
    else if (e.processed_at) outcome = "duplicate";
    else if (e.dead_lettered_at) outcome = "held";
    else {
      if (
        !(
          await one(
            db,
            "select next_attempt_at<=clock_timestamp() due from private.outbox where id=$1",
            [e.id],
          )
        ).due
      )
        return "deferred";
      await fanoutEventBatch(db, [e], emailQueue);
      outcome = "applied"; // Includes durable retry/dead-letter outcome; never an external email send.
    }
    await db.query(
      "update private.outbox_publications set status='consumed',consumed_at=clock_timestamp(),claim_token=null,lease_expires_at=null where id=$1",
      [p.id],
    );
    return outcome;
  });
}
