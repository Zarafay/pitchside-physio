import { mailAddress, mailSender } from "./mail-identity.ts";
import { createHash } from "node:crypto";
import { z } from "zod";
import { one, rows, transaction, type DB } from "./db.ts";
import type { FeedbackSource } from "./ses-feedback-source.ts";
const id = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
  date = z.iso.datetime({ offset: true });
const envelopeSchema = z.object({
  Type: z.literal("Notification"),
  MessageId: z.uuid(),
  TopicArn: z.string().max(512),
  Message: z.string().max(262144),
});
const eventSchema = z.object({
  eventType: z.enum([
    "Send",
    "Delivery",
    "DeliveryDelay",
    "Bounce",
    "Complaint",
    "Reject",
    "Rendering Failure",
  ]),
  mail: z.object({
    timestamp: date,
    messageId: id,
    source: z.string().max(320),
    sourceArn: z.string().max(512),
    sendingAccountId: z.string(),
    destination: z.array(z.email().max(320)).length(1),
    tags: z.record(z.string(), z.array(z.string().max(1024)).max(20)),
  }),
});
const recipientObjects = z
  .array(z.object({ emailAddress: z.email().max(320) }))
  .length(1);
const address = (s: string) => s.trim().toLowerCase();
const digest = (v: string) => createHash("sha256").update(v).digest("hex");
type HoldReason =
  | "invalid_envelope"
  | "invalid_event"
  | "unknown_attempt"
  | "mismatched_attempt"
  | "conflicting_receipt"
  | "conflicting_provider_id"
  | "invalid_time";
export type FeedbackOutcome = "applied" | "duplicate" | "held";
async function hold(
  db: DB,
  source: FeedbackSource,
  message: { id: string; body: string },
  reason: HoldReason,
): Promise<FeedbackOutcome> {
  await db.query(
    "insert into private.email_feedback_holds(queue_arn,message_id,digest,reason) values($1,$2,$3,$4) on conflict do nothing",
    [source.queueArn, message.id.slice(0, 200), digest(message.body), reason],
  );
  return "held";
}
function normalize(body: string, source: FeedbackSource) {
  const env = envelopeSchema.parse(JSON.parse(body));
  if (env.TopicArn !== source.topicArn) throw Error("envelope");
  const raw = JSON.parse(env.Message),
    e = eventSchema.parse(raw),
    m = e.mail;
  const single = (name: string) => {
    const value = m.tags[name];
    if (value?.length !== 1) throw Error("tag");
    return value[0];
  };
  if (
    m.sourceArn !== source.identityArn ||
    m.sendingAccountId !== source.accountId ||
    ![
      mailAddress(),
      mailSender(),
    ].includes(m.source) ||
    single("ses:configuration-set") !== source.configurationSet
  )
    throw Error("source");
  const attempt = z.uuid().parse(single("pitchside_attempt")),
    delivery = z.uuid().parse(single("pitchside_delivery"));
  const family = m.tags.pitchside_family
    ? z.literal("auth").parse(single("pitchside_family"))
    : undefined;
  let occurred = m.timestamp,
    bounceType: string | null = null,
    recipient = m.destination[0];
  if (e.eventType === "Delivery") {
    const d = z
      .object({ timestamp: date, recipients: z.array(z.email()).length(1) })
      .parse(raw.delivery);
    occurred = d.timestamp;
    recipient = d.recipients[0];
  }
  if (e.eventType === "DeliveryDelay") {
    const d = z
      .object({ timestamp: date, delayedRecipients: recipientObjects })
      .parse(raw.deliveryDelay);
    occurred = d.timestamp;
    recipient = d.delayedRecipients[0].emailAddress;
  }
  if (e.eventType === "Bounce") {
    const d = z
      .object({
        timestamp: date,
        bounceType: z.enum(["Permanent", "Transient", "Undetermined"]),
        bouncedRecipients: recipientObjects,
      })
      .parse(raw.bounce);
    occurred = d.timestamp;
    recipient = d.bouncedRecipients[0].emailAddress;
    bounceType = d.bounceType;
  }
  if (e.eventType === "Complaint") {
    const d = z
      .object({ timestamp: date, complainedRecipients: recipientObjects })
      .parse(raw.complaint);
    occurred = d.timestamp;
    recipient = d.complainedRecipients[0].emailAddress;
  }
  if (address(recipient) !== address(m.destination[0]))
    throw Error("recipient");
  return {
    messageId: env.MessageId,
    attempt,
    delivery,
    providerId: m.messageId,
    eventType: e.eventType,
    occurred,
    mailTime: m.timestamp,
    recipient: address(recipient),
    bounceType,
    ...(family ? { family } : {}),
  };
}
// Internal consumer boundary: call only after the SQS/STS/topic-policy checks.
// There is intentionally no HTTP endpoint for browser-supplied provider JSON.
export async function applySesFeedback(
  source: FeedbackSource,
  message: { id: string; body: string },
): Promise<FeedbackOutcome> {
  if (!message.id || message.id.length > 200)
    throw Error("Invalid queue message identity");
  if (Buffer.byteLength(message.body) > 262144)
    return transaction((db) => hold(db, source, message, "invalid_envelope"));
  let n: ReturnType<typeof normalize>;
  try {
    n = normalize(message.body, source);
  } catch {
    return transaction((db) => hold(db, source, message, "invalid_event"));
  }
  const hash = digest(JSON.stringify(n));
  if (n.family === "auth")
    return transaction(async (db) => {
      const result = await one(
        db,
        "select private.apply_auth_email_feedback($1,$2,$3,$4,$5) outcome",
        [source.scope, source.topicArn, source.queueArn, message.id, n],
      );
      return result.outcome as FeedbackOutcome;
    });
  return transaction(async (db) => {
    await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
      `ses-receipt:${source.topicArn}:${n.messageId}`,
    ]);
    // Match the sender's delivery -> attempt lock order; do not hold locks over IO.
    const d = await one(
      db,
      "select * from private.deliveries where id=$1 for update",
      [n.delivery],
    );
    const a = await one(
      db,
      "select * from private.email_provider_attempts where id=$1 for update",
      [n.attempt],
    );
    if (!d || !a) return hold(db, source, message, "unknown_attempt");
    if (
      d.email_provider !== "ses" ||
      a.delivery_id !== d.id ||
      a.provider_scope !== source.scope ||
      d.email_provider_scope !== source.scope ||
      address(a.recipient) !== n.recipient
    )
      return hold(db, source, message, "mismatched_attempt");
    const existing = await one(
      db,
      "select * from private.email_provider_receipts where topic_arn=$1 and message_id=$2",
      [source.topicArn, n.messageId],
    );
    if (existing) {
      if (existing.digest === hash) return "duplicate";
      await markFeedbackReview(db, d.id, n.attempt);
      return hold(db, source, message, "conflicting_receipt");
    }
    if (
      await one(
        db,
        "select 1 from private.auth_email_receipts where topic_arn=$1 and message_id=$2",
        [source.topicArn, n.messageId],
      )
    ) {
      await markFeedbackReview(db, d.id, n.attempt);
      return hold(db, source, message, "conflicting_receipt");
    }
    const clock = await one(db, "select clock_timestamp() now");
    if (
      new Date(n.mailTime).getTime() <
        new Date(a.started_at).getTime() - 300000 ||
      new Date(n.mailTime).getTime() > new Date(clock.now).getTime() + 300000 ||
      new Date(n.occurred).getTime() <
        new Date(n.mailTime).getTime() - 300000 ||
      new Date(n.occurred).getTime() > new Date(clock.now).getTime() + 300000
    )
      return hold(db, source, message, "invalid_time");
    if (
      (a.provider_id && a.provider_id !== n.providerId) ||
      (d.email_attempt_token === a.id &&
        d.provider_id &&
        d.provider_id !== n.providerId) ||
      (await one(
        db,
        "select id from private.email_provider_attempts where provider_scope=$1 and provider_id=$2 and id<>$3 union all select id from private.auth_email_attempts where provider_scope=$1 and provider_id=$2",
        [source.scope, n.providerId, a.id],
      ))
    ) {
      await markFeedbackReview(db, d.id, n.attempt);
      return hold(db, source, message, "conflicting_provider_id");
    }
    // Serialize same provider IDs across different delivery rows as well.
    await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
      `ses-id:${source.scope}:${n.providerId}`,
    ]);
    if (
      await one(
        db,
        "select id from private.email_provider_attempts where provider_scope=$1 and provider_id=$2 and id<>$3 union all select id from private.auth_email_attempts where provider_scope=$1 and provider_id=$2",
        [source.scope, n.providerId, a.id],
      )
    ) {
      await markFeedbackReview(db, d.id, n.attempt);
      return hold(db, source, message, "conflicting_provider_id");
    }
    await db.query(
      "update private.email_provider_attempts set provider_id=$2 where id=$1 and provider_id is null",
      [a.id, n.providerId],
    );
    await db.query(
      "insert into private.email_provider_receipts(topic_arn,message_id,attempt_id,provider_id,event_type,occurred_at,bounce_type,digest) values($1,$2,$3,$4,$5,$6,$7,$8)",
      [
        source.topicArn,
        n.messageId,
        a.id,
        n.providerId,
        n.eventType,
        n.occurred,
        n.bounceType,
        hash,
      ],
    );
    if (
      n.eventType === "Complaint" ||
      (n.eventType === "Bounce" && n.bounceType === "Permanent")
    )
      await db.query(
        "insert into private.email_suppressions(email,reason) values($1,$2) on conflict(email) do update set reason=case when private.email_suppressions.reason='ses_hard_bounce' and excluded.reason='ses_complaint' then excluded.reason else private.email_suppressions.reason end",
        [
          n.recipient,
          n.eventType === "Complaint" ? "ses_complaint" : "ses_hard_bounce",
        ],
      );
    if (d.email_attempt_token === a.id) {
      const facts = await rows(
        db,
        "select event_type,occurred_at from private.email_provider_receipts where attempt_id=$1",
        [a.id],
      );
      const types = new Set(facts.map((f) => f.event_type));
      const status =
        d.email_feedback_status === "review"
          ? "review"
          : types.has("Complaint")
            ? "complained"
            : types.has("Bounce")
              ? "bounced"
              : types.has("Reject") || types.has("Rendering Failure")
                ? "rejected"
                : types.has("Delivery")
                  ? "delivered"
                  : types.has("DeliveryDelay")
                    ? "delayed"
                    : "accepted";
      await db.query(
        "update private.deliveries set status=case when email_feedback_status='review' then status else 'accepted' end,provider_id=coalesce(provider_id,$2),email_feedback_status=$3,email_feedback_at=$4,claim_token=null,lease_expires_at=null,error=case when $3='review' then error else null end where id=$1 and email_attempt_token=$5",
        [
          d.id,
          n.providerId,
          status,
          new Date(
            Math.max(...facts.map((f) => new Date(f.occurred_at).getTime())),
          ),
          a.id,
        ],
      );
    }
    return "applied";
  });
}
async function markFeedbackReview(
  db: DB,
  deliveryId: string,
  attemptId: string,
) {
  await db.query(
    "update private.deliveries set status='ambiguous',email_feedback_status='review',error='Conflicting SES evidence requires operator review',claim_token=null,lease_expires_at=null where id=$1 and email_attempt_token=$2",
    [deliveryId, attemptId],
  );
}
// Used under the delivery row lock. A late HTTP response can bind its journal
// identity but never bypass the existing lease fence on delivery state.
export async function bindSesResponse(
  db: DB,
  deliveryId: string,
  attemptId: string,
  providerId: string,
) {
  const a = await one(
    db,
    "select * from private.email_provider_attempts where id=$1 and delivery_id=$2 for update",
    [attemptId, deliveryId],
  );
  if (!a) return true;
  await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
    `ses-id:${a.provider_scope}:${providerId}`,
  ]);
  const collision = await one(
    db,
    "select id from private.email_provider_attempts where provider_scope=$1 and provider_id=$2 and id<>$3 union all select id from private.auth_email_attempts where provider_scope=$1 and provider_id=$2",
    [a.provider_scope, providerId, a.id],
  );
  if (collision || (a.provider_id && a.provider_id !== providerId)) {
    await markFeedbackReview(db, deliveryId, attemptId);
    return false;
  }
  await db.query(
    "update private.email_provider_attempts set provider_id=$2 where id=$1 and provider_id is null",
    [a.id, providerId],
  );
  return true;
}
