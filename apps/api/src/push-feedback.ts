import { one, rows, transaction, type DB } from "./db.ts";
import { summarizePush } from "./push-delivery.ts";
import {
  feedbackDigest,
  pushFeedbackRecord,
  validFeedbackEndpoint,
  type PushFeedbackRecord,
} from "./push-feedback-normalize.ts";
import type { PushFeedbackSource } from "./push-feedback-source.ts";
type Outcome = "applied" | "duplicate" | "held";
type Reason =
  | "invalid_event"
  | "unknown_attempt"
  | "mismatched_attempt"
  | "conflicting_receipt"
  | "conflicting_outcome"
  | "invalid_time";
async function hold(
  db: DB,
  s: PushFeedbackSource,
  m: { id: string; body: string },
  reason: Reason,
): Promise<Outcome> {
  await db.query(
    "insert into private.push_feedback_holds(queue_arn,message_id,digest,reason) values($1,$2,$3,$4) on conflict do nothing",
    [s.queueArn, m.id, feedbackDigest(m.body), reason],
  );
  return "held";
}
async function lockAttempt(db: DB, id: string) {
  const target = await one(
    db,
    "select j.* from private.push_attempts a join private.push_jobs j on j.id=a.job_id where a.id=$1",
    [id],
  );
  if (!target) return null;
  // Same profile -> device -> parent -> child order as dispatch/account closure.
  await db.query("select id from public.profiles where id=$1 for share", [
    target.user_id,
  ]);
  await db.query(
    "select id from private.device_tokens where id=$1 for update",
    [target.device_id],
  );
  if (
    !(await one(
      db,
      "select id from private.deliveries where id=$1 for update",
      [target.delivery_id],
    ))
  )
    return null;
  const job = await one(
    db,
    "select * from private.push_jobs where id=$1 for update",
    [target.id],
  );
  const attempt = await one(
    db,
    "select * from private.push_attempts where id=$1",
    [id],
  );
  return job && attempt ? { job, attempt } : null;
}
async function review(db: DB, id: string) {
  const locked = await lockAttempt(db, id);
  if (!locked || locked.job.provider_id !== locked.attempt.provider_id) return;
  await db.query(
    "update private.push_jobs set feedback_status='review',status='ambiguous',error='PUSH_FEEDBACK_REVIEW',updated_at=clock_timestamp() where id=$1",
    [locked.job.id],
  );
  await summarizePush(db, locked.job.delivery_id);
}
// Only the policy-verified queue consumer may call this internal boundary.
// SNS logs have no client attempt tag: missing Publish IDs cannot be guessed
// from an endpoint/time window. Such feedback stays held for reconciliation.
export async function applyPushFeedback(
  source: PushFeedbackSource,
  message: { id: string; body: string },
): Promise<Outcome> {
  if (!message.id || message.id.length > 200)
    throw Error("Invalid feedback message identity");
  let n: PushFeedbackRecord;
  try {
    if (Buffer.byteLength(message.body) > 65536) throw Error("size");
    n = pushFeedbackRecord.parse(JSON.parse(message.body));
    if (
      n.sourceScope !== source.scope ||
      !source.logs.some((l) => l.name === n.logGroup) ||
      (n.result.type === "delivery" &&
        !validFeedbackEndpoint(source, n.logGroup, n.result.endpoint))
    )
      throw Error("source");
  } catch {
    return transaction((db) => hold(db, source, message, "invalid_event"));
  }
  if (n.result.type === "invalid")
    return transaction((db) => hold(db, source, message, "invalid_event"));
  const record = n,
    result = n.result,
    digest = feedbackDigest(JSON.stringify(n));
  return transaction(async (db) => {
    await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
      `push-receipt:${source.scope}:${record.logGroup}:${record.eventId}`,
    ]);
    const existing = await one(
      db,
      "select * from private.push_receipts where source_scope=$1 and log_group=$2 and event_id=$3",
      [source.scope, record.logGroup, record.eventId],
    );
    if (existing) {
      if (existing.digest === digest) {
        const conflict = await one(
          db,
          "select 1 from private.push_receipts where attempt_id=$1 and status<>$2 limit 1",
          [existing.attempt_id, existing.status],
        );
        return conflict
          ? hold(db, source, message, "conflicting_outcome")
          : "duplicate";
      }
      await review(db, existing.attempt_id);
      return hold(db, source, message, "conflicting_receipt");
    }
    const candidates = await rows(
      db,
      "select a.id from private.push_attempts a join private.push_jobs j on j.id=a.job_id where j.provider_scope=$1 and a.provider_id=$2 limit 2",
      [source.push.scope, result.providerId],
    );
    if (candidates.length !== 1)
      return hold(
        db,
        source,
        message,
        candidates.length ? "mismatched_attempt" : "unknown_attempt",
      );
    const locked = await lockAttempt(db, candidates[0].id);
    if (!locked) return hold(db, source, message, "unknown_attempt");
    const { job: j, attempt: a } = locked;
    if (
      a.outcome !== "accepted" ||
      a.provider_id !== result.providerId ||
      j.provider_id !== result.providerId ||
      j.provider_scope !== source.push.scope ||
      a.endpoint !== result.endpoint ||
      (result.tokenHash !== null && result.tokenHash !== j.token_hash) ||
      !["accepted", "failed", "ambiguous"].includes(j.status)
    )
      return hold(db, source, message, "mismatched_attempt");
    const clock = await one(db, "select clock_timestamp() now");
    const published = new Date(result.publishedAt).getTime(),
      logged = new Date(record.loggedAt).getTime(),
      now = new Date(clock.now).getTime();
    if (
      published < new Date(a.started_at).getTime() - 300000 ||
      published > now + 300000 ||
      logged < published - 300000 ||
      logged > now + 300000
    )
      return hold(db, source, message, "invalid_time");
    await db.query(
      "insert into private.push_receipts(source_scope,log_group,event_id,attempt_id,provider_id,status,invalid_token,logged_at,published_at,digest) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
      [
        source.scope,
        record.logGroup,
        record.eventId,
        a.id,
        result.providerId,
        result.status,
        result.invalidToken,
        record.loggedAt,
        result.publishedAt,
        digest,
      ],
    );
    const conflict = await one(
      db,
      "select 1 from private.push_receipts where attempt_id=$1 and status<>$2 limit 1",
      [a.id, result.status],
    );
    const outcome =
      conflict || j.feedback_status === "review"
        ? "review"
        : result.status === "SUCCESS"
          ? "service_accepted"
          : "failed";
    const status =
      outcome === "review"
        ? "ambiguous"
        : outcome === "failed"
          ? "failed"
          : "accepted";
    await db.query(
      "update private.push_jobs set feedback_status=$2,feedback_at=greatest(feedback_at,$3::timestamptz),status=$4,error=$5,updated_at=clock_timestamp() where id=$1",
      [
        j.id,
        outcome,
        record.loggedAt,
        status,
        outcome === "review"
          ? "PUSH_FEEDBACK_REVIEW"
          : outcome === "failed"
            ? "PUSH_PROVIDER_DELIVERY_FAILED"
            : null,
      ],
    );
    // Never revoke on contradictory evidence or without an exact logged token.
    if (
      outcome === "failed" &&
      result.invalidToken &&
      result.tokenHash === j.token_hash
    )
      await db.query(
        "update private.device_tokens set enabled=false,session_id=null,revision=revision+1,updated_at=clock_timestamp() where id=$1 and user_id=$2 and session_id=$3 and revision=$4 and encode(sha256(convert_to(token,'UTF8')),'hex')=$5",
        [j.device_id, j.user_id, j.session_id, a.device_revision, j.token_hash],
      );
    await summarizePush(db, j.delivery_id);
    if (conflict) return hold(db, source, message, "conflicting_outcome");
    return "applied";
  });
}
