import { mailSender } from "./mail-identity.ts";
import { randomUUID } from "node:crypto";
import nodemailer, { type SendMailOptions } from "nodemailer";
import { pool, one, transaction } from "./db.ts";
import { guestVerificationCode } from "./guest-support-access.ts";
import { emailContentHash, findLocalCapture } from "./email-evidence.ts";
import { EmailTransportError } from "./email-transport.ts";
export async function claimGuestVerificationMail(id?: string) {
  return transaction(async (db) => {
    // Unknown SMTP outcomes never auto-resend: a new user-requested challenge is the recovery path.
    await db.query(
      "update private.guest_support_challenges set mail_status=case when send_started_at is not null then 'ambiguous' when mail_attempts>=6 then 'failed' else 'queued' end,claim_token=null,lease_expires_at=null where id in(select id from private.guest_support_challenges where mail_status='sending' and lease_expires_at<=clock_timestamp() order by lease_expires_at,id for update skip locked limit 100)",
    );
    await db.query(
      "update private.guest_support_challenges set mail_status='suppressed' where id in(select id from private.guest_support_challenges where mail_status='queued' and (expires_at<=clock_timestamp() or revoked_at is not null or verified_at is not null or failed_attempts>=5) order by expires_at,id for update skip locked limit 100)",
    );
    const c = await one(
      db,
      `select id from private.guest_support_challenges where mail_status='queued' and next_attempt_at<=clock_timestamp() and mail_attempts<6 and expires_at>clock_timestamp() and revoked_at is null and verified_at is null and failed_attempts<5 and ($1::uuid is null or id=$1) order by next_attempt_at,id for update skip locked limit 1`,
      [id ?? null],
    );
    if (!c) return null;
    return one(
      db,
      `update private.guest_support_challenges set mail_status='sending',mail_attempts=mail_attempts+1,claim_token=$2,lease_expires_at=clock_timestamp()+interval '60 seconds',send_started_at=null where id=$1 returning id,claim_token,mail_attempts`,
      [c.id, randomUUID()],
    );
  });
}
export async function deliverGuestVerificationMail(
  claim: any,
  send: (mail: SendMailOptions) => Promise<unknown>,
) {
  let started = false;
  try {
    const mail = await transaction(async (db) => {
      const c = await one(
        db,
        `select q.*,c.email from private.guest_support_challenges q join private.support_contacts c on c.id=q.contact_id
        where q.id=$1 and q.claim_token=$2 and q.mail_status='sending' and q.lease_expires_at>clock_timestamp() and q.expires_at>clock_timestamp() and q.revoked_at is null and q.verified_at is null and q.failed_attempts<5 and not exists(select 1 from private.email_suppressions s where lower(s.email)=c.email) for update of q`,
        [claim.id, claim.claim_token],
      );
      if (
        !c ||
        !(
          await one(
            db,
            "select $1::timestamptz>clock_timestamp() and $2::timestamptz>clock_timestamp() valid",
            [c.expires_at, c.lease_expires_at],
          )
        )?.valid
      )
        return null;
      const subject = "Verify your Pitchside support enquiry";
      const text = `Your verification code is ${guestVerificationCode(c.id)}.\n\nEnter it in the Pitchside support form where you requested it. This code expires at ${new Date(c.expires_at).toISOString()} (UTC).\nReference: ${c.contact_id}\n\nIf you did not request this code, ignore this email. It does not sign you into a Pitchside account. Do not share this code.`;
      const messageId = `guest-support-${c.id}@pitchsidephysio.ie`;
      await db.query(
        "update private.guest_support_challenges set send_started_at=clock_timestamp(),smtp_message_id=$3,smtp_content_hash=$4 where id=$1 and claim_token=$2",
        [c.id, claim.claim_token, messageId, emailContentHash(subject, text)],
      );
      return {
        from: mailSender(),
        to: c.email,
        subject,
        text,
        messageId: `<${messageId}>`,
      };
    });
    if (!mail) {
      await finish(claim, "suppressed");
      return;
    }
    started = true;
    await send(mail);
    await finish(claim, "accepted");
  } catch (e: any) {
    const explicit = e instanceof EmailTransportError ? e.outcome : null;
    const rejected =
      ["ECONNECTION", "ECONNREFUSED", "EDNS", "EAUTH", "EENVELOPE"].includes(
        e.code,
      ) ||
      [421, 450, 451, 452, 550, 551, 552, 553, 554].includes(e.responseCode);
    await finish(
      claim,
      !started || explicit === "retryable" || rejected
        ? claim.mail_attempts >= 6
          ? "failed"
          : "queued"
        : explicit === "permanent"
          ? "failed"
          : "ambiguous",
    );
  }
}
async function finish(c: any, status: string) {
  await pool.query(
    `update private.guest_support_challenges set mail_status=$3,claim_token=null,lease_expires_at=null,
 next_attempt_at=clock_timestamp()+least(900,30*power(2,mail_attempts-1))*interval '1 second'
 where id=$1 and claim_token=$2 and mail_status='sending' and lease_expires_at>clock_timestamp()`,
    [c.id, c.claim_token, status],
  );
}
export async function reconcileGuestVerificationMail(id: string) {
  const c = await one(
    pool,
    `select q.*,c.email smtp_recipient from private.guest_support_challenges q join private.support_contacts c on c.id=q.contact_id where q.id=$1 and q.mail_status='ambiguous'`,
    [id],
  );
  if (!c) return false;
  const evidence = await findLocalCapture(c);
  if (evidence.outcome !== "matched") return false;
  await pool.query(
    "update private.guest_support_challenges set mail_status='accepted' where id=$1 and mail_status='ambiguous' and smtp_message_id=$2 and smtp_content_hash=$3",
    [c.id, c.smtp_message_id, c.smtp_content_hash],
  );
  return true;
}
export async function processGuestVerificationMail() {
  const transport = nodemailer.createTransport({
    host: "127.0.0.1",
    port: Number(process.env.LOCAL_SMTP_PORT || 55425),
    secure: false,
    ignoreTLS: true,
    connectionTimeout: 4000,
    greetingTimeout: 4000,
    socketTimeout: 5000,
  });
  try {
    for (let n = 0; n < 5; n++) {
      const c = await claimGuestVerificationMail();
      if (!c) break;
      await deliverGuestVerificationMail(c, async (mail) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            transport.sendMail(mail),
            new Promise((_, reject) => {
              timer = setTimeout(
                () => reject(new EmailTransportError("ambiguous")),
                15_000,
              );
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      });
    }
  } finally {
    transport.close();
  }
}
