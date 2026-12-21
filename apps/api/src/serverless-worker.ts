import { scheduleNextReminder, wakePendingMail } from "./notification-wakeups.ts";
import { setTimeout as delay } from "node:timers/promises";
import { createConversationLiveStore } from "./conversation-live-store.ts";
import { processStagingGuestEmail } from "./staging-email.ts";
import { purgeEmailChangeAddresses } from "./email-change-notice.ts";
import {
  monitorNotificationQueues,
  remindDueIncidents,
} from "./operational-incidents.ts";
import { monitorAuthEmail } from "./auth-email-operations.ts";
import { monitorGuestEmail } from "./guest-email-operations.ts";
import { monitorEmailCapacity } from "./email-capacity-monitor.ts";
import { monitorBankPayoutChecks } from "./payments/bank-payout-health.ts";
import { monitorBackupVerifications } from "./backup-verification.ts";
import { syncProfileMedia } from "./staging-media.ts";
import { pool, sessionPool, requireRuntimeDatabaseContext } from "./db.ts";
import { processEvents } from "./events.ts";
import {
  processConfiguredSmtpAuthEmail,
  processConfiguredSmtpEmail,
} from "./smtp-worker.ts";
import { localWorkerTasks } from "./local-workers.ts";
import type { Job } from "./serverless-jobs.ts";

// These tasks are bounded and their business mutations use durable database state.
// Never invoke the local supervisor, Mailpit, ClamAV socket or simulated payments.
const groups = {
  media: ["case-file-cleanup", "document-scans", "case-file-scans"],
  reminders: ["scheduling"],
  maintenance: [
    "rate-maintenance",
    "closure-maintenance",
    "account-closures",
    "badge-rules",
  ],
  payments: [
    "provider-events",
    "refund-dispatch",
    "payment-cancellations",
    "transfer-dispatch",
    "bank-payout-sync",
    "bank-payout-discovery",
    "provider-recovery",
  ],
};

// A burst of concurrent workers can exhaust the session pool briefly.
// Retry connection acquisition only, before acquiring a lock or doing work.
async function workerSession() {
  for (let attempt = 0; ; attempt++) {
    try {
      return await sessionPool.connect();
    } catch (error) {
      if (attempt >= 5 || !(error instanceof Error) ||
          !error.message.includes("EMAXCONNSESSION")) throw error;
      await delay(400 * 2 ** attempt + Math.random() * 300);
    }
  }
}

export async function runServerlessJob(job: Job) {
  requireRuntimeDatabaseContext();
  if (job === "reminders") await scheduleNextReminder();
  try {
    await runGroup(job);
  } finally {
    await wakePendingMail(pool, job);
  }
}

async function runGroup(job: Job) {
  if (job === "guest") return processStagingGuestEmail();
  if (job === "auth") {
    await pool.query("select private.maintain_auth_email()");
    await processConfiguredSmtpAuthEmail();
    return;
  }
  if (job === "events") {
    await processEvents("essential");
    await processEvents("discovery");
    await processConfiguredSmtpEmail();
    return;
  }
  const tasks = new Map(localWorkerTasks().map((t) => [t.name, t]));
  // Keep sessions pinned only for scheduled groups. SMTP and event claims use SKIP LOCKED.
  const db = await workerSession();
  let locked = false;
  const key = "pitchside:serverless:" + job;
  try {
    locked = (
      await db.query(
        "select pg_try_advisory_lock(hashtextextended($1,0)) held",
        [key],
      )
    ).rows[0].held;
    if (!locked) return;
    let failed = false;
    const extra =
      job === "media"
        ? [() => syncProfileMedia(pool)]
        : job === "maintenance"
          ? [
              () => createConversationLiveStore().prune(),
              purgeEmailChangeAddresses,
              monitorNotificationQueues,
              monitorAuthEmail,
              monitorGuestEmail,
              monitorEmailCapacity,
              monitorBankPayoutChecks,
              monitorBackupVerifications,
              remindDueIncidents,
            ]
          : [];
    for (const check of extra) {
      try {
        await check();
      } catch {
        failed = true;
        console.error("Scheduled check failed", { name: check.name });
      }
    }
    for (const name of groups[job]) {
      if (
        name.endsWith("-scans") &&
        (!process.env.SCANNER_ORIGIN || !process.env.SCANNER_TOKEN)
      )
        continue;
      const task = tasks.get(name);
      if (!task) throw Error("Missing worker task");
      try {
        await task.run();
      } catch {
        failed = true;
        console.error("Scheduled task failed", { name });
      }
    }
    if (failed) throw Error("Scheduled worker failure");
  } finally {
    try {
      if (locked)
        await db.query("select pg_advisory_unlock(hashtextextended($1,0))", [
          key,
        ]);
    } finally {
      db.release(true);
    }
  }
}
