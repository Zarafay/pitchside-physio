import {
  localWorkerTasks,
  workerStages,
  workerFailureCategories,
} from "@pitchside/contracts/worker-health";
// Public, allowlisted diagnostics only. Never render provider identifiers/errors.
export const incidentServices = [
  "work_queue",
  "notification_queue",
  "email_queue",
  "email_feedback",
] as const;
export const incidentRoles = ["publisher", "consumer"] as const;
export const incidentOperations = [
  "preflight",
  "publish",
  "receive",
  "acknowledge",
  "defer",
] as const;
export type IncidentSource = {
  service: (typeof incidentServices)[number];
  role: (typeof incidentRoles)[number];
  operation: (typeof incidentOperations)[number];
};
type Incident = {
  worker_task?: string | null;
  worker_problem?: string | null;
  worker_failure_category?: string | null;
  worker_failure_stage?: string | null;
  kind?: string;
  component?: string;
  source_service?: string | null;
  source_role?: string | null;
  source_operation?: string | null;
};
const services = {
  work_queue: "Work queue",
  notification_queue: "Notification queue",
  email_queue: "Email queue",
  email_feedback: "Email feedback",
};
const operations = {
  preflight: "Access checks",
  publish: "Queue publish",
  receive: "Queue read",
  acknowledge: "Queue acknowledgement",
  defer: "Retry deferral",
};
const recoveries = {
  preflight:
    "Queue access checks passed. Processing and delivery are checked separately.",
  publish:
    "The queue accepted a publication. This does not confirm delivery to a recipient.",
  receive: "A queue read succeeded. The batch may have been empty.",
  acknowledge:
    "Queue acknowledgement succeeded. This confirms removal from the queue, not delivery to a recipient.",
  defer:
    "Queue retry deferral succeeded. Processing and delivery are checked separately.",
};
function known<T extends Record<string, string>>(
  map: T,
  key: string | null | undefined,
) {
  return key && Object.hasOwn(map, key) ? map[key] : undefined;
}
export function incidentPresentation(row: Incident) {
  const title =
    row.component === "email_capacity"
      ? row.kind === "ops.queue_lag"
        ? "Email quota observer overdue"
        : "Shared email capacity unavailable"
      : known(
          {
            "ops.worker_unhealthy": "Worker needs attention",
            "ops.queue_lag": "Notifications delayed",
            "ops.email_blocked": "Email sending blocked",
            "ops.provider_outage": "Provider outage",
            "ops.backup_restore_failed": "Backup or restore failed",
            "ops.security_incident": "Security incident",
          },
          row.kind,
        ) || "Operational incident";
  const component =
    known(
      {
        outbox: "Notification processing",
        email: "Email delivery",
        guest_email: "Guest enquiry email",
        auth_email: "Auth email",
        email_capacity: "Shared email capacity",
        push: "Push delivery",
        worker: "Background processing",
        backup: "Backup and restore",
        security: "Account security",
        bank_payout: "Bank payout provider checks",
      },
      row.component,
    ) || "System monitoring";
  const service = known(services, row.source_service);
  const role = known(
    { publisher: "Publisher", consumer: "Consumer" },
    row.source_role,
  );
  const operation = known(operations, row.source_operation);
  const detailed =
    row.kind === "ops.provider_outage" && service && role && operation;
  if (row.kind === "ops.worker_unhealthy") {
    const task =
      row.worker_task &&
      (localWorkerTasks as readonly string[]).includes(row.worker_task)
        ? row.worker_task.replaceAll("-", " ")
        : "Background task";
    const problem = known(
      {
        repeated_failure: "Repeated failures",
        missing_success: "Successful cycle overdue",
        healthy: "Successful cycle observed",
      },
      row.worker_problem,
    );
    const category =
      row.worker_problem !== "healthy" &&
      row.worker_failure_category &&
      (workerFailureCategories as readonly string[]).includes(
        row.worker_failure_category,
      )
        ? row.worker_failure_category.replaceAll("_", " ")
        : null;
    const stage =
      row.worker_problem !== "healthy" &&
      row.worker_failure_stage &&
      (workerStages as readonly string[]).includes(row.worker_failure_stage)
        ? row.worker_failure_stage.replaceAll("-", " ")
        : null;
    return {
      title,
      detail: [task, problem, category, stage].filter(Boolean).join(" · "),
      recovery:
        "A newer successful task cycle was recorded. This does not confirm individual bookings or message delivery.",
    };
  }
  return {
    title,
    detail: detailed ? `${service} · ${role} · ${operation}` : component,
    recovery:
      row.component === "email_capacity"
        ? row.kind === "ops.queue_lag"
          ? "A newer successful quota check was recorded. This does not confirm email delivery."
          : "Sending capacity is available again. Queue processing and recipient delivery are checked separately."
        : row.kind === "ops.security_incident"
          ? "An administrator completed this owner-reported review. This does not certify account security."
          : row.component === "backup"
            ? "A newer local dump, restore, comparison and cleanup completed. Production recovery and recovery-time objectives remain separate checks."
            : row.component === "bank_payout"
              ? "A newer provider check succeeded. This does not confirm bank arrival or completion of a full account scan."
              : row.component === "auth_email"
                ? "The Auth email queue no longer has the monitored condition. A closed review does not confirm delivery or resend a code."
                : row.component === "guest_email"
                  ? "The guest email queue no longer has the monitored condition. A closed review does not confirm delivery."
                  : detailed
                    ? known(recoveries, row.source_operation)!
                    : row.kind === "ops.email_blocked"
                      ? "The email provider accepted a send. This does not confirm delivery to a recipient."
                      : row.kind === "ops.queue_lag"
                        ? "The monitored queue no longer has overdue work. This does not confirm delivery to a recipient."
                        : "Monitoring confirmed recovery.",
  };
}
