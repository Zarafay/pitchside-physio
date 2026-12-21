import { requestAddress } from "./runtime-config.ts";
import {
  guestSecretInput as secret,
  guestSessionInput,
  guestReadInput,
} from "./guest-support-input.ts";
export { guestSessionInput } from "./guest-support-input.ts";
import { readGuestMessages } from "./guest-support-messages.ts";
import {
  createHash,
  createHmac,
  timingSafeEqual,
  randomUUID,
} from "node:crypto";
import { z } from "zod";
import type { Express } from "express";
import { pool, one, transaction, ensure, AppError, type DB } from "./db.ts";
import { consumeRateLimit, rateLimitKey } from "./rate-limit.ts";
import { provisionalPolicy as policy } from "@pitchside/contracts/policies";
export const guestConsentVersion = "guest-support-access-v1";
export const guestChallengeInput = z
  .object({
    request_id: z.uuid(),
    reference: z.uuid(),
    email: z
      .email()
      .max(254)
      .transform((x) => x.toLowerCase()),
    consent: z.literal(true),
  })
  .strict();
const verifyInput = z
  .object({
    challenge_id: z.uuid(),
    code: z.string().regex(/^\d{8}$/),
    session_secret: secret,
  })
  .strict();
export const guestSecretHash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export function guestVerificationCode(challengeId: string) {
  // Purpose-separated HMAC makes a durable code without storing a recoverable bearer secret.
  const key = process.env.RATE_LIMIT_SECRET!;
  rateLimitKey(key, "configuration-check", "guest-support");
  const bytes = createHmac("sha256", Buffer.from(key, "hex"))
    .update(`guest-support-code:v1:${challengeId}`)
    .digest();
  return (bytes.readUInt32BE(0) % 100_000_000).toString().padStart(8, "0");
}
export async function guestBudget(
  scope: string,
  subject: string,
  capacity: number,
  seconds: number,
) {
  const result = await consumeRateLimit(
    pool,
    rateLimitKey(process.env.RATE_LIMIT_SECRET!, scope, subject),
    capacity,
    seconds,
  );
  if (!result.allowed)
    throw new AppError(429, "Too many attempts. Please try again later.");
}
export async function requestGuestChallenge(input: unknown, ip: string) {
  const v = guestChallengeInput.parse(input);
  // Commit abuse budgets independently, including unknown references/addresses and retries.
  await guestBudget("guest-support:request-ip:v1", ip, 5, 60);
  await guestBudget("guest-support:request-email:v1", v.email, 3, 3600);
  const hash = rateLimitKey(
    process.env.RATE_LIMIT_SECRET!,
    "guest-support:request:v1",
    JSON.stringify([v.reference, v.email, guestConsentVersion]),
  );
  return transaction(async (db) => {
    await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
      `guest-proof:${v.request_id}`,
    ]);
    const prior = await one(
      db,
      "select id,request_hash from private.guest_support_challenges where request_id=$1",
      [v.request_id],
    );
    if (prior) {
      ensure(
        prior.request_hash === hash,
        409,
        "This verification request changed. Start again.",
      );
      return {
        challenge_id: prior.id,
        expires_in: policy.guestSupportCodeSeconds,
      };
    }
    await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
      `guest-contact:${v.reference}`,
    ]);
    const c = await one(
      db,
      "select id from private.support_contacts where id=$1 and email=$2",
      [v.reference, v.email],
    );
    if (c)
      await db.query(
        "update private.guest_support_challenges set revoked_at=clock_timestamp(),mail_status=case when mail_status in('queued','sending') then 'suppressed' else mail_status end where contact_id=$1 and verified_at is null and revoked_at is null",
        [c.id],
      );
    const row = await one(
      db,
      `insert into private.guest_support_challenges(request_id,request_hash,contact_id,consent_version,expires_at,mail_status)
      values($1,$2,$3,$4,clock_timestamp()+$5*interval '1 second',$6) returning id`,
      [
        v.request_id,
        hash,
        c?.id ?? null,
        guestConsentVersion,
        policy.guestSupportCodeSeconds,
        c ? "queued" : "suppressed",
      ],
    );
    // Same shape for unknown contacts; no submitted message or private identity is returned.
    return { challenge_id: row.id, expires_in: policy.guestSupportCodeSeconds };
  });
}
export async function verifyGuestChallenge(input: unknown, ip: string) {
  const v = verifyInput.parse(input);
  await guestBudget("guest-support:verify-ip:v1", ip, 10, 60);
  const result = await transaction(async (db) => {
    // Keep mutation ordering consistent with replies: case, proof, then session.
    const hint = await one(
      db,
      "select contact_id from private.guest_support_challenges where id=$1",
      [v.challenge_id],
    );
    if (hint?.contact_id)
      await one(
        db,
        "select id from private.support_cases where contact_id=$1 for update",
        [hint.contact_id],
      );
    const c = await one(
      db,
      "select *,expires_at>clock_timestamp() unexpired from private.guest_support_challenges where id=$1 for update",
      [v.challenge_id],
    );
    if (
      !c ||
      !c.contact_id ||
      !c.unexpired ||
      c.revoked_at ||
      c.failed_attempts >= 5
    )
      return null;
    if (
      !(
        await one(db, "select $1::timestamptz>clock_timestamp() valid", [
          c.expires_at,
        ])
      )?.valid
    )
      return null;
    const correct = timingSafeEqual(
      Buffer.from(v.code),
      Buffer.from(guestVerificationCode(c.id)),
    );
    if (!correct) {
      await db.query(
        "update private.guest_support_challenges set failed_attempts=least(5,failed_attempts+1) where id=$1",
        [c.id],
      );
      return null;
    }
    const hash = guestSecretHash(v.session_secret);
    if (c.verified_at) {
      return one(
        db,
        "select expires_at from private.guest_support_sessions where challenge_id=$1 and secret_hash=$2 and revoked_at is null and expires_at>clock_timestamp()",
        [c.id, hash],
      );
    }
    const existing = await one(
      db,
      "select 1 from private.guest_support_sessions where secret_hash=$1",
      [hash],
    );
    if (existing) return null;
    const session = await one(
      db,
      `insert into private.guest_support_sessions(challenge_id,secret_hash,expires_at) values($1,$2,clock_timestamp()+$3*interval '1 second') on conflict(secret_hash) do nothing returning expires_at`,
      [c.id, hash, policy.guestSupportSessionSeconds],
    );
    if (!session) return null;
    await db.query(
      "update private.guest_support_challenges set verified_at=clock_timestamp() where id=$1",
      [c.id],
    );
    await db.query(
      `insert into private.guest_support_preferences(contact_id,proof_id) values($1,$2)
      on conflict(contact_id) do update set proof_id=excluded.proof_id,version=guest_support_preferences.version+1,updated_at=clock_timestamp()`,
      [c.contact_id, c.id],
    );
    return session;
  });
  ensure(
    result,
    401,
    "Code invalid or expired. Check the latest email or request a new code.",
  );
  return result;
}
export async function guestSession(db: DB, input: unknown, lock = false) {
  const v = guestSessionInput.parse(input);
  const s = await one(
    db,
    `select s.id,s.expires_at,c.contact_id,c.verified_at from private.guest_support_sessions s
    join private.guest_support_challenges c on c.id=s.challenge_id
    where s.secret_hash=$1 and c.contact_id=$2 and s.expires_at>clock_timestamp() and s.revoked_at is null and c.verified_at is not null and c.revoked_at is null ${lock ? "for share of c,s" : ""}`,
    [guestSecretHash(v.session_secret), v.reference],
  );
  ensure(s, 401, "Guest access expired. Verify your email again.");
  ensure(
    (
      await one(db, "select $1::timestamptz>clock_timestamp() valid", [
        s.expires_at,
      ])
    )?.valid,
    401,
    "Guest access expired. Verify your email again.",
  );
  return s;
}
export async function readGuestSupport(input: unknown) {
  return transaction(async (db) => {
    await db.query(
      "set transaction isolation level repeatable read, read only",
    );
    const { reference, session_secret, ...query } = guestReadInput.parse(input);
    const s = await guestSession(db, { reference, session_secret });
    const info = await one(
      db,
      `select c.id,c.status,c.created_at,c.updated_at,c.response_due_at,c.response_hours,
      x.name,x.topic,x.message,$2::timestamptz access_expires_at from private.support_cases c
      join private.support_contacts x on x.id=c.contact_id where c.contact_id=$1`,
      [s.contact_id, s.expires_at],
    );
    ensure(info, 404, "Enquiry not found.");
    return {
      ...info,
      messages: await readGuestMessages(db, info.id, s.id, query),
      email_updates: await one(
        db,
        "select enabled,version from private.guest_support_preferences where contact_id=$1",
        [s.contact_id],
      ),
    };
  });
}
export async function closeGuestAccess(input: unknown) {
  const v = guestSessionInput.parse(input);
  await pool.query(
    `update private.guest_support_sessions s set revoked_at=clock_timestamp()
    from private.guest_support_challenges c where c.id=s.challenge_id and c.contact_id=$1 and s.secret_hash=$2 and s.revoked_at is null`,
    [v.reference, guestSecretHash(v.session_secret)],
  );
  return { closed: true };
}
export function guestSupportRoutes(app: Express) {
  const ip = (req: any) => requestAddress(req);
  app.post("/api/v1/guest-support/challenge", async (req, res) =>
    res.json(await requestGuestChallenge(req.body, ip(req))),
  );
  app.post("/api/v1/guest-support/verify", async (req, res) =>
    res.json(await verifyGuestChallenge(req.body, ip(req))),
  );
  app.post("/api/v1/guest-support/read", async (req, res) =>
    res.json(await readGuestSupport(req.body)),
  );
  app.post("/api/v1/guest-support/close", async (req, res) =>
    res.json(await closeGuestAccess(req.body)),
  );
}
