import { startSecurityReview } from "./security-activity.ts";
import {
  localWorkerTasks,
  workerProblems,
  workerFailureCategories,
  workerStages,
} from "@pitchside/contracts/worker-health";
import {
  incidentServices,
  incidentRoles,
  incidentOperations,
  incidentPresentation,
} from "@pitchside/contracts/incident-presentation";
import { provisionalPolicy } from "@pitchside/contracts/policies";
import { createHash } from "node:crypto";
import type { Express } from "express";
import { z } from "zod";
import { admin } from "./auth.ts";
import { one, rows, transaction, ensure, type DB } from "./db.ts";
import { admins, audit, emit } from "./events.ts";
import { canReceiveOperationsAlert } from "./operations-alerts.ts";
const kinds = z.enum([
  "ops.worker_unhealthy",
  "ops.queue_lag",
  "ops.email_blocked",
  "ops.provider_outage",
  "ops.backup_restore_failed",
  "ops.security_incident",
]);
const observation = z
  .object({
    kind: kinds,
    sourceKey: z.string().min(1).max(180),
    component: z.enum([
      "outbox",
      "email",
      "guest_email",
      "auth_email",
      "email_capacity",
      "push",
      "worker",
      "backup",
      "security",
      "bank_payout",
    ]),
    revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    failing: z.boolean(),
    worker: z
      .object({
        task: z.enum(localWorkerTasks),
        problem: z.enum(workerProblems),
        category: z.enum(workerFailureCategories).nullable(),
        stage: z.enum(workerStages).nullable(),
      })
      .strict()
      .optional(),
    source: z
      .object({
        service: z.enum(incidentServices),
        role: z.enum(incidentRoles),
        operation: z.enum(incidentOperations),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine(
    (v) =>
      !v.source ||
      (v.kind === "ops.provider_outage" &&
        v.component === "worker" &&
        (v.source.role === "publisher"
          ? ["preflight", "publish"]
          : ["preflight", "receive", "acknowledge", "defer"]
        ).includes(v.source.operation) &&
        (v.source.service !== "email_feedback" ||
          (v.source.role === "consumer" &&
            ["preflight", "receive", "acknowledge"].includes(
              v.source.operation,
            )))),
    "Invalid incident source",
  )
  .refine(
    (v) =>
      v.kind === "ops.worker_unhealthy"
        ? v.component === "worker" &&
          !!v.worker &&
          (v.worker.problem === "healthy"
            ? !v.failing && !v.worker.category && !v.worker.stage
            : v.failing) &&
          (!v.worker.stage || !!v.worker.category)
        : !v.worker,
    "Invalid worker incident",
  );
export const incidentEvents = new Set([
  ...kinds.options,
  "ops.incident_acknowledged",
  "ops.incident_recovered",
  "ops.urgent_notice_unacknowledged",
]);
export const incidentPolicy = {
  queueLagSeconds: provisionalPolicy.operationalQueueLagSeconds,
  acknowledgementSeconds: provisionalPolicy.operationalAcknowledgementSeconds,
  acknowledgementPolicyVersion:
    provisionalPolicy.operationalAcknowledgementPolicyVersion,
};
async function notice(
  db: DB,
  row: any,
  type: string,
  actor: string | null = null,
) {
  await emit(
    db,
    type,
    "operational_incident",
    row.id,
    actor,
    await admins(db),
    { incident_cycle: row.cycle, incident_revision: row.revision },
  );
}
// Internal observation boundary; callers hold a source lock before reading facts.
// No HTTP endpoint can assert a source failure or recovery.
export async function observeIncident(
  db: DB,
  input: z.input<typeof observation>,
) {
  const v = observation.parse(input);
  await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
    `incident:${v.kind}:${v.sourceKey}`,
  ]);
  let row = await one(
    db,
    "select * from private.operational_incidents where kind=$1 and source_key=$2 for update",
    [v.kind, v.sourceKey],
  );
  if (row && Number(row.source_revision) >= v.revision) return row;
  if (!row) {
    if (!v.failing) return null;
    row = await one(
      db,
      "insert into private.operational_incidents(kind,source_key,component,status,source_revision,acknowledgement_seconds,acknowledgement_policy_version,acknowledgement_due_at,source_service,source_role,source_operation,worker_task,worker_problem,worker_failure_category,worker_failure_stage) values($1,$2,$3,'open',$4,$5,$6,clock_timestamp()+($5::integer*interval '1 second'),$7,$8,$9,$10,$11,$12,$13) returning *",
      [
        v.kind,
        v.sourceKey,
        v.component,
        v.revision,
        incidentPolicy.acknowledgementSeconds,
        incidentPolicy.acknowledgementPolicyVersion,
        v.source?.service ?? null,
        v.source?.role ?? null,
        v.source?.operation ?? null,
        v.worker?.task ?? null,
        v.worker?.problem ?? null,
        v.worker?.category ?? null,
        v.worker?.stage ?? null,
      ],
    );
    await notice(db, row, v.kind);
    await audit(db, null, "operations.incident_opened", row.id, {
      cycle: row.cycle,
      component: row.component,
    });
    return row;
  }
  ensure(
    row.component === v.component,
    409,
    "Incident source identity changed.",
  );
  if (v.source) {
    ensure(
      !row.source_service ||
        (row.source_service === v.source.service &&
          row.source_role === v.source.role &&
          row.source_operation === v.source.operation),
      409,
      "Incident source identity changed.",
    );
    if (!row.source_service)
      row = await one(
        db,
        "update private.operational_incidents set source_service=$2,source_role=$3,source_operation=$4 where id=$1 returning *",
        [row.id, v.source.service, v.source.role, v.source.operation],
      );
  }
  if (v.worker) {
    ensure(
      row.worker_task === v.worker.task,
      409,
      "Incident worker identity changed.",
    );
    row = await one(
      db,
      "update private.operational_incidents set worker_problem=$2,worker_failure_category=$3,worker_failure_stage=$4 where id=$1 returning *",
      [row.id, v.worker.problem, v.worker.category, v.worker.stage],
    );
  }
  const reopen = v.failing && row.status === "recovered";
  const recover = !v.failing && row.status !== "recovered";
  if (reopen) {
    row = await one(
      db,
      "update private.operational_incidents set status='open',cycle=cycle+1,revision=revision+1,source_revision=$2,opened_at=clock_timestamp(),observed_at=clock_timestamp(),acknowledged_at=null,acknowledged_by=null,recovered_at=null,reminded_at=null,acknowledgement_seconds=$3,acknowledgement_policy_version=$4,acknowledgement_due_at=clock_timestamp()+($3::integer*interval '1 second') where id=$1 returning *",
      [
        row.id,
        v.revision,
        incidentPolicy.acknowledgementSeconds,
        incidentPolicy.acknowledgementPolicyVersion,
      ],
    );
    await notice(db, row, v.kind);
    await audit(db, null, "operations.incident_opened", row.id, {
      cycle: row.cycle,
      component: row.component,
    });
  } else if (recover) {
    row = await one(
      db,
      "update private.operational_incidents set status='recovered',revision=revision+1,source_revision=$2,observed_at=clock_timestamp(),recovered_at=clock_timestamp() where id=$1 returning *",
      [row.id, v.revision],
    );
    await notice(db, row, "ops.incident_recovered");
    await audit(db, null, "operations.incident_recovered", row.id, {
      cycle: row.cycle,
    });
  } else
    row = await one(
      db,
      "update private.operational_incidents set source_revision=$2,observed_at=clock_timestamp() where id=$1 returning *",
      [row.id, v.revision],
    );
  return row;
}
export async function incidentContext(db: DB, e: any, uid: string) {
  if (
    e.resource_type !== "operational_incident" ||
    !incidentEvents.has(e.event_type) ||
    !(await canReceiveOperationsAlert(db, e, uid))
  )
    return null;
  const row = await one(
    db,
    "select * from private.operational_incidents where id=$1",
    [e.resource_id],
  );
  if (
    !row ||
    row.cycle !== e.metadata?.incident_cycle ||
    row.revision !== e.metadata?.incident_revision
  )
    return null;
  if (
    e.event_type === "ops.incident_recovered"
      ? row.status !== "recovered"
      : e.event_type === "ops.incident_acknowledged"
        ? row.status !== "acknowledged"
        : row.status !== "open"
  )
    return null;
  const presentation = incidentPresentation(row);
  const text =
    row.kind === "ops.security_incident"
      ? row.status === "recovered"
        ? "An administrator completed this owner-reported review. This does not certify account security."
        : row.status === "acknowledged"
          ? "An administrator is reviewing an owner-reported activity alert."
          : "An account owner reported an activity alert they do not recognise. This is not confirmed compromise."
      : e.event_type === "ops.incident_recovered"
        ? presentation.recovery
        : e.event_type === "ops.incident_acknowledged"
          ? "An administrator has acknowledged this incident. Monitoring will confirm recovery."
          : e.event_type === "ops.urgent_notice_unacknowledged"
            ? "An open incident still needs administrator acknowledgement."
            : "Monitoring detected an issue requiring administrator attention.";
  return {
    title:
      row.kind === "ops.security_incident"
        ? row.status === "recovered"
          ? "Account activity review completed"
          : row.status === "acknowledged"
            ? "Account activity review started"
            : "Owner activity report needs review"
        : row.component === "bank_payout"
          ? e.event_type === "ops.incident_recovered"
            ? "Bank payout checks recovered"
            : e.event_type === "ops.incident_acknowledged"
              ? "Bank payout issue acknowledged"
              : e.event_type === "ops.urgent_notice_unacknowledged"
                ? "Bank payout issue still needs attention"
                : "Bank payout checks need attention"
          : undefined,
    href:
      row.status === "recovered"
        ? "/admin?tab=incidents&filter=recovered"
        : "/admin?tab=incidents",
    body: `${presentation.title}: ${presentation.detail}. ${text} Open the incident queue for its current status.`,
  };
}
export async function remindIncident(db: DB, id: string) {
  const row = await one(
    db,
    "select * from private.operational_incidents where id=$1 and status='open' and reminded_at is null and acknowledgement_due_at<=clock_timestamp() for update",
    [id],
  );
  if (!row) return false;
  await db.query(
    "update private.operational_incidents set reminded_at=clock_timestamp() where id=$1",
    [id],
  );
  await notice(db, row, "ops.urgent_notice_unacknowledged");
  return true;
}
export async function monitorNotificationQueues(scope: string | null = null) {
  const key =
    scope === null ? "local" : createHash("sha256").update(scope).digest("hex");
  // A single source lock covers the sample and its monotonic observation revision.
  return transaction(async (db) => {
    await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
      `notification-monitor:${key}`,
    ]);
    const result = [];
    for (const component of ["outbox", "email"] as const) {
      const sample = await one(
        db,
        component === "outbox"
          ? "select exists(select 1 from private.outbox where queue_scope is not distinct from $1 and processed_at is null and dead_lettered_at is null and event_type not like 'ops.%' and next_attempt_at<clock_timestamp()-($2*interval '1 second')) failing"
          : "select exists(select 1 from private.deliveries d left join public.notifications n on n.id=d.notification_id join private.outbox o on o.id=coalesce(n.event_id,d.invitation_event_id) where d.channel='email' and d.status='queued' and d.email_queue_scope is not distinct from $1 and o.event_type not like 'ops.%' and d.next_attempt_at<clock_timestamp()-($2*interval '1 second')) failing",
        [scope, incidentPolicy.queueLagSeconds],
      );
      const revision = Number(
        (
          await one(
            db,
            "select nextval('private.operational_observation_revision') revision",
          )
        ).revision,
      );
      const row = await observeIncident(db, {
        kind: "ops.queue_lag",
        sourceKey: `${key}:${component}`,
        component,
        revision,
        failing: sample.failing,
      });
      if (row) {
        await remindIncident(db, row.id);
        result.push(row.id);
      }
    }
    return result;
  });
}
export async function remindDueIncidents() {
  return transaction(async (db) => {
    const due = await rows(
      db,
      "select id from private.operational_incidents where status='open' and reminded_at is null and acknowledgement_due_at<=clock_timestamp() order by acknowledgement_due_at,id for update skip locked limit 40",
    );
    for (const row of due) await remindIncident(db, row.id);
    return due.length;
  });
}
export function operationalIncidentRoutes(app: Express) {
  app.post("/api/v1/admin/incidents/:id/acknowledge", async (req, res) => {
    const actor = admin(req),
      id = z.uuid().parse(req.params.id),
      v = z
        .object({
          revision: z.number().int().positive(),
          reason: z.string().trim().min(10).max(1000),
        })
        .strict()
        .parse(req.body);
    await transaction(async (db) => {
      // Revalidate authority inside the mutation, including concurrent revocation.
      const current = await one(
        db,
        "select id from public.profiles where id=$1 and is_admin and account_state='active' and verification_status<>'suspended' for share",
        [actor.id],
      );
      ensure(current, 403, "Administrator access required.");
      const report = await one(
        db,
        "select * from private.security_activity_reports where incident_id=$1 for update",
        [id],
      );
      const session = await one(
        db,
        "select * from private.active_auth_session($1,$2)",
        [req.authSessionId, actor.id],
      );
      ensure(
        session?.aal === "aal2" && session?.factor_status === "verified",
        403,
        "Administrator sign-in changed.",
      );
      const row = await one(
        db,
        "select * from private.operational_incidents where id=$1 for update",
        [id],
      );
      ensure(row, 404, "Incident not found.");
      ensure(
        row.status === "open" && row.revision === v.revision,
        409,
        "This incident changed. Refresh before acknowledging.",
      );
      const updated = await one(
        db,
        "update private.operational_incidents set status='acknowledged',revision=revision+1,acknowledged_at=clock_timestamp(),acknowledged_by=$2 where id=$1 returning *",
        [id, actor.id],
      );
      await audit(db, actor.id, "operations.incident_acknowledged", id, {
        reason: v.reason,
        cycle: row.cycle,
      });
      await startSecurityReview(db, report, actor.id);
      await notice(db, updated, "ops.incident_acknowledged", actor.id);
    });
    res.json({ acknowledged: true });
  });
}
