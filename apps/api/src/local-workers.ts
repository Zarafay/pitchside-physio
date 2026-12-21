import { evaluateBadgeRules } from "./badge-rules.ts";
import { monitorEmailCapacity } from "./email-capacity-monitor.ts";
import { processAdvertRefundEvents } from "./payments/advert-refund-events.ts";
import { processLocalAuthEmail } from "./auth-email.ts";
import { processAdvertEvents } from "./payments/advert-events.ts";
import { monitorBackupVerifications } from "./backup-verification.ts";
import { processBankPayouts } from "./payments/bank-payouts.ts";
import { discoverBankPayouts } from "./payments/bank-payout-discovery.ts";
import { monitorBankPayoutChecks } from "./payments/bank-payout-health.ts";
import { dispatchTransfers } from "./payments/practitioner-transfers.ts";
import { monitorGuestEmail } from "./guest-email-operations.ts";
import { monitorAuthEmail } from "./auth-email-operations.ts";
import { processConnectAccounts } from "./payments/connect-accounts.ts";
import { maintainGuestAccess } from "./guest-support-maintenance.ts";
import { processGuestUpdates } from "./guest-support-updates.ts";
import { processGuestVerificationMail } from "./guest-support-mail.ts";
import { observeWorkerTask, monitorWorkerHealth } from "./worker-health.ts";
import {
  monitorNotificationQueues,
  remindDueIncidents,
} from "./operational-incidents.ts";
import {
  processCaseFiles,
  cleanupCaseFileObjects,
} from "./case-file-workers.ts";
import { pool } from "./db.ts";
import { purgeEmailChangeAddresses } from "./email-change-notice.ts";
import { pruneRateLimits } from "./rate-limit.ts";
import {
  purgeClosureAddresses,
  processAccountClosures,
} from "./account-closure.ts";
import { schedule } from "./scheduler.ts";
import { dispatchCancellations } from "./payments/payment-cancellations.ts";
import { dispatchRefunds } from "./payments/refund-requests.ts";
import { recoverProviderEvents } from "./payments/provider-recovery.ts";
import { scanAdvertRefundEvents } from "./payments/advert-refund-scan.ts";
import { scanAdvertEvents } from "./payments/advert-scan.ts";
import { processProviderEvents } from "./payments/provider-events.ts";
import { processDocumentScans } from "./document-quarantine.ts";
import { runWorker } from "./events.ts";
import type { WorkerTask } from "./worker-supervisor.ts";

export function localWorkerMode(value = process.env.LOCAL_WORKER_MODE) {
  if (value === undefined || value === "embedded") return "embedded" as const;
  if (value === "external") return "external" as const;
  throw Error("LOCAL_WORKER_MODE must be embedded or external");
}
// Fixed local composition. No environment flag can enable SES/SNS/SQS here.
export function localWorkerTasks(observeHealth = false): WorkerTask[] {
  const tasks: WorkerTask[] = [
    { name: "badge-rules", intervalMs: 5000, run: evaluateBadgeRules },
    { name: "auth-email", intervalMs: 1000, run: processLocalAuthEmail },
    {
      name: "rate-maintenance",
      intervalMs: 60000,
      run: async () => {
        await pruneRateLimits(pool);
        await pool.query("select private.prune_password_risk()");
        await maintainGuestAccess();
      },
    },
    {
      name: "closure-maintenance",
      intervalMs: 2500,
      run: purgeClosureAddresses,
    },
    {
      name: "email-identity-maintenance",
      intervalMs: 2500,
      run: async () => {
        await purgeEmailChangeAddresses();
        await processGuestVerificationMail();
        await processGuestUpdates();
      },
    },
    { name: "account-closures", intervalMs: 2500, run: processAccountClosures },
    { name: "scheduling", intervalMs: 2500, run: schedule },
    {
      name: "payment-cancellations",
      intervalMs: 5000,
      run: dispatchCancellations,
    },
    { name: "refund-dispatch", intervalMs: 5000, run: dispatchRefunds },
    { name: "bank-payout-sync", intervalMs: 5000, run: processBankPayouts },
    {
      name: "bank-payout-discovery",
      intervalMs: 5000,
      run: discoverBankPayouts,
    },
    { name: "transfer-dispatch", intervalMs: 5000, run: dispatchTransfers },
    {
      name: "provider-recovery",
      intervalMs: 5000,
      run: async () => {
        const results = await Promise.allSettled([
          recoverProviderEvents(),
          scanAdvertEvents(),
          scanAdvertRefundEvents(),
        ]);
        const failed = results.filter((r) => r.status === "rejected");
        if (failed.length)
          throw new AggregateError(
            failed.map((r) => r.reason),
            "Provider recovery task failed",
          );
      },
    },
    {
      name: "provider-events",
      intervalMs: 2500,
      run: async () => {
        await processProviderEvents();
        await processAdvertEvents();
        await processAdvertRefundEvents();
        await processConnectAccounts();
      },
    },
    {
      name: "document-scans",
      intervalMs: 2500,
      run: () => processDocumentScans(1),
    },
    { name: "case-file-scans", intervalMs: 2500, run: processCaseFiles },
    {
      name: "case-file-cleanup",
      intervalMs: 2500,
      run: cleanupCaseFileObjects,
    },
    {
      name: "notifications",
      intervalMs: 2500,
      run: () => runWorker("essential"),
    },
    {
      name: "notifications-discovery",
      intervalMs: 2500,
      run: () => runWorker("discovery"),
    },
    {
      name: "operational-monitor",
      intervalMs: 30000,
      run: async () => {
        await monitorWorkerHealth();
        await monitorNotificationQueues();
        await monitorGuestEmail();
        await monitorAuthEmail();
        await monitorEmailCapacity();
        await monitorBankPayoutChecks();
        await monitorBackupVerifications();
        await remindDueIncidents();
      },
    },
  ];
  return observeHealth ? tasks.map((task) => observeWorkerTask(task)) : tasks;
}
