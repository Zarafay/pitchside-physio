import { mailSender } from "./mail-identity.ts";
import { webLink } from "./origins.ts";
import { randomUUID } from "node:crypto";
import nodemailer, { type SendMailOptions } from "nodemailer";
import { one, transaction, pool, type DB } from "./db.ts";
import { EmailTransportError } from "./email-transport.ts";
import { emailContentHash, findLocalCapture } from "./email-evidence.ts";
export async function enqueueGuestUpdate(
  db: DB,
  caseId: string,
  eventId: string,
  purpose: "reply" | "status",
) {
  return one(
    db,
    `insert into private.guest_support_deliveries(case_id,event_id,purpose,preference_version,proof_id)
 select c.id,$2,$3,p.version,p.proof_id from private.support_cases c join private.guest_support_preferences p on p.contact_id=c.contact_id
 join private.guest_support_challenges q on q.id=p.proof_id and q.contact_id=c.contact_id where c.id=$1 and p.enabled and q.verified_at is not null and q.revoked_at is null
 on conflict(event_id) do nothing returning id`,
    [caseId, eventId, purpose],
  );
}
export async function guestUpdateContext(db: DB, id: string) {
  return one(
    db,
    `select d.*,x.email,c.status case_status from private.guest_support_deliveries d
 join private.support_cases c on c.id=d.case_id join private.support_contacts x on x.id=c.contact_id
 join private.guest_support_preferences p on p.contact_id=c.contact_id and p.version=d.preference_version and p.proof_id=d.proof_id
 join private.guest_support_challenges q on q.id=d.proof_id and q.contact_id=c.contact_id
 join private.outbox e on e.id=d.event_id
 where d.id=$1 and d.expires_at>clock_timestamp() and p.enabled and q.verified_at is not null and q.revoked_at is null
 and not exists(select 1 from private.email_suppressions s where lower(s.email)=x.email)
 and ((d.purpose='reply' and e.event_type='support.guest_reply_sent' and e.resource_type='support_guest_message' and e.metadata->>'case_id'=c.id::text
 and exists(select 1 from private.guest_support_messages m where m.id=e.resource_id and m.case_id=c.id and m.event_id=e.id and m.author_kind='staff' and m.author_id=e.actor_id and m.content_removed_at is null))
 or(d.purpose='status' and e.event_type='support.case_status_changed' and e.resource_type='support_case' and e.resource_id=c.id
 and exists(select 1 from private.support_case_transitions t where t.event_id=e.id and t.case_id=c.id and t.to_version=c.version and t.status=c.status and t.action='status' and e.metadata->>'case_version'=t.to_version::text and t.actor_id is not distinct from e.actor_id)))`,
    [id],
  );
}
export async function claimGuestUpdate(id?: string) {
  return transaction(async (db) => {
    await db.query(
      `update private.guest_support_deliveries set status=case when smtp_started_at is not null then 'ambiguous' when attempts>=6 then 'failed' else 'queued' end,claim_token=null,lease_expires_at=null where id in(select id from private.guest_support_deliveries where status='sending' and lease_expires_at<=clock_timestamp() order by lease_expires_at,id for update skip locked limit 100)`,
    );
    await db.query(
      `update private.guest_support_deliveries set status='suppressed' where id in(select id from private.guest_support_deliveries where status='queued' and expires_at<=clock_timestamp() order by expires_at,id for update skip locked limit 100)`,
    );
    const d = await one(
      db,
      "select id from private.guest_support_deliveries where status='queued' and expires_at>clock_timestamp() and attempts<6 and next_attempt_at<=clock_timestamp() and ($1::uuid is null or id=$1) order by next_attempt_at,id for update skip locked limit 1",
      [id ?? null],
    );
    if (!d) return null;
    return one(
      db,
      "update private.guest_support_deliveries set status='sending',attempts=attempts+1,claim_token=$2,lease_expires_at=clock_timestamp()+interval '60 seconds',smtp_started_at=null where id=$1 returning id,claim_token,attempts",
      [d.id, randomUUID()],
    );
  });
}
async function finish(c: any, status: string) {
  await pool.query(
    "update private.guest_support_deliveries set status=$3,claim_token=null,lease_expires_at=null,next_attempt_at=clock_timestamp()+least(900,30*power(2,attempts-1))*interval '1 second' where id=$1 and status='sending' and claim_token=$2 and lease_expires_at>clock_timestamp()",
    [c.id, c.claim_token, status],
  );
}
export async function deliverGuestUpdate(
  claim: any,
  send: (mail: SendMailOptions) => Promise<unknown>,
) {
  let started = false;
  try {
    const mail = await transaction(async (db) => {
      const hint = await one(
        db,
        "select case_id from private.guest_support_deliveries where id=$1",
        [claim.id],
      );
      if (!hint) return null;
      await one(
        db,
        "select id from private.support_cases where id=$1 for share",
        [hint.case_id],
      );
      const owned = await one(
        db,
        "select id from private.guest_support_deliveries where id=$1 and status='sending' and claim_token=$2 and lease_expires_at>clock_timestamp() for update",
        [claim.id, claim.claim_token],
      );
      if (!owned) return null;
      const d = await guestUpdateContext(db, claim.id);
      if (!d) return null;
      if (
        !(
          await one(db, "select $1::timestamptz>clock_timestamp() valid", [
            d.lease_expires_at,
          ])
        )?.valid
      )
        return null;
      const subject =
        d.purpose === "reply"
          ? "Pitchside support has replied"
          : "Your Pitchside enquiry has an update";
      const text = `${d.purpose === "reply" ? "A new support reply is ready." : "Your support enquiry status has changed."}\n\nOpen ${webLink("/support")} and choose Track an existing enquiry. Verify your mailbox to read it securely.\nReference: ${d.case_id}\n\nYou can turn off enquiry update emails in that secure view. This notice contains no private message or sign-in code.`;
      const messageId = `guest-update-${d.id}@pitchsidephysio.ie`;
      await db.query(
        "update private.guest_support_deliveries set smtp_started_at=clock_timestamp(),smtp_message_id=$3,smtp_recipient=$4,smtp_content_hash=$5 where id=$1 and claim_token=$2",
        [
          d.id,
          claim.claim_token,
          messageId,
          d.email,
          emailContentHash(subject, text),
        ],
      );
      return {
        from: mailSender(),
        to: d.email,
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
        ? claim.attempts >= 6
          ? "failed"
          : "queued"
        : explicit === "permanent"
          ? "failed"
          : "ambiguous",
    );
  }
}
export async function reconcileGuestUpdate(id: string) {
  const d = await one(
    pool,
    "select * from private.guest_support_deliveries where id=$1 and status='ambiguous'",
    [id],
  );
  if (!d) return false;
  const proof = await findLocalCapture(d);
  if (proof.outcome !== "matched") return false;
  await pool.query(
    "update private.guest_support_deliveries set status='accepted' where id=$1 and status='ambiguous' and smtp_message_id=$2 and smtp_content_hash=$3",
    [id, d.smtp_message_id, d.smtp_content_hash],
  );
  return true;
}
export async function processGuestUpdates() {
  const smtp = nodemailer.createTransport({
    host: "127.0.0.1",
    port: 55425,
    secure: false,
    ignoreTLS: true,
    connectionTimeout: 4000,
    greetingTimeout: 4000,
    socketTimeout: 5000,
  });
  try {
    for (let n = 0; n < 2; n++) {
      const c = await claimGuestUpdate();
      if (!c) break;
      await deliverGuestUpdate(c, async (mail) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            smtp.sendMail(mail),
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
    smtp.close();
  }
}
