import { one, pool, transaction } from "./db.ts";
import {
  claimLockedEmail,
  deliverClaimedEmail,
  recoverExpiredEmailClaims,
} from "./events.ts";
import { createSmtpEmailTransport } from "./smtp-email.ts";
import { loadSmtpConfiguration } from "./smtp-configuration.ts";

/** Shared by the local worker and fallback monitor. Durable claims serialize
 * consumers; only explicitly routed, newly generated messages are eligible. */
export async function processConfiguredSmtpEmail() {
  if (
    !(await one(
      pool,
      "select 1 from private.deliveries where email_provider='smtp' and status in('queued','sending') limit 1",
    ))
  )
    return 0;
  const configuration = loadSmtpConfiguration();
  if (!configuration)
    throw Error("Configured SMTP delivery credentials unavailable.");
  const transport = createSmtpEmailTransport(configuration);
  try {
    await recoverExpiredEmailClaims(undefined, false, "smtp");
    let sent = 0;
    for (let i = 0; i < 3; i++) {
      const claim = await transaction(async (db) => {
        const d = await one(
          db,
          `select d.id from private.deliveries d
          where d.email_provider='smtp' and d.email_provider_scope=$1 and d.email_queue_scope is null
          and d.channel='email' and d.status='queued' and d.next_attempt_at<=clock_timestamp()
          and d.attempts-d.email_capacity_deferrals<6
          order by d.created_at,d.id for update of d skip locked limit 1`,
          [transport.scope],
        );
        return d ? claimLockedEmail(db, d.id) : null;
      });
      if (!claim) break;
      await deliverClaimedEmail(claim, transport);
      sent++;
    }
    return sent;
  } finally {
    transport.close();
  }
}

/** Auth payloads stay encrypted in the existing handoff until dispatch. */
export async function processConfiguredSmtpAuthEmail() {
  if (
    !(await one(
      pool,
      `select 1 from private.auth_email_jobs j join private.auth_email_deliveries d on d.job_id=j.id
    where j.provider='smtp' and d.status='queued' and j.expires_at>clock_timestamp() limit 1`,
    ))
  )
    return 0;
  const configuration = loadSmtpConfiguration();
  if (!configuration)
    throw Error("Configured SMTP delivery credentials unavailable.");
  const transport = createSmtpEmailTransport(configuration);
  const { dispatchAuthEmail } = await import("./auth-email.ts");
  try {
    let processed = 0;
    for (let i = 0; i < 3; i++) {
      if ((await dispatchAuthEmail(transport)) === "idle") break;
      processed++;
    }
    return processed;
  } finally {
    transport.close();
  }
}
