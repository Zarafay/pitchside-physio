import {
  administratorSession,
  liveWorkspaceSession,
} from "./workspace-session.ts";
import type { Express } from "express";
import { z } from "zod";
import { admin, user, type User } from "./auth.ts";
import { one, ensure, transaction, type DB } from "./db.ts";
import { audit, emit } from "./events.ts";
import { observeIncident } from "./operational-incidents.ts";
import { readAdminPage } from "./admin-page.ts";
import { securityResponseError } from "../../../packages/contracts/src/security-response.ts";

const events = {
  recognise: "auth.activity_recognised",
  report: "auth.activity_reported",
  review: "auth.security_review_started",
  resolve: "auth.security_review_resolved",
} as const;
export const securityActivityEvents = new Set<string>(Object.values(events));
const command = z
  .object({
    action: z.enum(["recognise", "report"]),
    expected_version: z.number().int().min(0).max(2147483646),
  })
  .strict();
async function currentActor(
  db: DB,
  u: User,
  session: string | undefined,
  administrator = false,
) {
  ensure(session, 401, "Please sign in again.");
  const p = await one(
    db,
    "select * from public.profiles where id=$1 and account_state='active' and verification_status<>'suspended' for share",
    [u.id],
  );
  ensure(
    p && (!administrator || (p.is_admin && administratorSession(u))),
    403,
    "Account access changed.",
  );
  ensure(
    administrator
      ? await liveWorkspaceSession(db, session, u.id)
      : await one(db, "select 1 from private.active_auth_session($1,$2)", [
          session,
          u.id,
        ]),
    403,
    "Your sign-in changed. Sign in again.",
  );
}
async function record(
  db: DB,
  row: any,
  action: keyof typeof events,
  actor: string,
  note: string | null = null,
) {
  await emit(
    db,
    events[action],
    "security_activity_report",
    row.id,
    actor,
    [row.user_id],
    { report_version: row.version },
  );
  const event = await one(
    db,
    "select id from private.outbox where resource_type='security_activity_report' and resource_id=$1 and metadata->>'report_version'=$2",
    [row.id, String(row.version)],
  );
  await db.query(
    "insert into private.security_activity_transitions(report_id,version,action,actor_id,public_note,event_id) values($1,$2,$3,$4,$5,$6)",
    [row.id, row.version, action, actor, note, event.id],
  );
  await audit(db, actor, `security.activity_${action}`, row.id, {
    version: row.version,
  });
}
// The source is an existing, exact, owner-only Auth risk notice, not an HTTP assertion of compromise.
export async function respondToActivity(
  db: DB,
  u: User,
  session: string | undefined,
  id: string,
  input: unknown,
) {
  const v = command.parse(input);
  await currentActor(db, u, session);
  await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
    `security-activity:${id}`,
  ]);
  const source = await one(
    db,
    "select id from private.outbox where id=$1 and event_type='auth.suspicious_session' and resource_type='profile' and resource_id=$2 and actor_id is null and recipient_ids=array[$2::uuid] and metadata->>'reason'='valid_password_after_failed_checks'",
    [id, u.id],
  );
  ensure(source, 404, "Account activity not found.");
  let row = await one(
    db,
    "select * from private.security_activity_reports where id=$1 for update",
    [id],
  );
  const prior = await one(
    db,
    "select * from private.security_activity_transitions where report_id=$1 and version=$2",
    [id, v.expected_version + 1],
  );
  if (prior) {
    ensure(
      prior.action === v.action && prior.actor_id === u.id,
      409,
      "This activity changed. Refresh before responding.",
    );
    return { status: row.status, version: row.version, replayed: true };
  }
  ensure(
    (row?.version ?? 0) === v.expected_version &&
      (!row || (row.status === "recognised" && v.action === "report")),
    409,
    "This activity changed. Refresh before responding.",
  );
  const version = (row?.version ?? 0) + 1;
  const incident =
    v.action === "report"
      ? await observeIncident(db, {
          kind: "ops.security_incident",
          sourceKey: `owner-report:${id}`,
          component: "security",
          revision: version,
          failing: true,
        })
      : null;
  row = await one(
    db,
    `insert into private.security_activity_reports(id,user_id,status,version,incident_id) values($1,$2,$3,$4,$5)
   on conflict(id) do update set status=excluded.status,version=excluded.version,incident_id=excluded.incident_id,updated_at=clock_timestamp() returning *`,
    [
      id,
      u.id,
      v.action === "report" ? "open" : "recognised",
      version,
      incident?.id ?? null,
    ],
  );
  await record(db, row, v.action, u.id);
  return { status: row.status, version: row.version, replayed: false };
}
// Called by incident acknowledgement while holding report BEFORE incident locks.
export async function startSecurityReview(db: DB, report: any, actor: string) {
  if (!report) return;
  ensure(
    report.status === "open",
    409,
    "This security review changed. Refresh the queue.",
  );
  const row = await one(
    db,
    "update private.security_activity_reports set status='in_review',version=version+1,updated_at=clock_timestamp() where id=$1 returning *",
    [report.id],
  );
  await record(db, row, "review", actor);
}
export async function resolveSecurityReview(
  db: DB,
  u: User,
  session: string | undefined,
  id: string,
  input: unknown,
) {
  const v = z
    .object({
      expected_version: z.number().int().positive().max(2147483646),
      public_note: z
        .string()
        .trim()
        .superRefine((value, context) => {
          const error = securityResponseError(value);
          if (error) context.addIssue({ code: "custom", message: error });
        }),
    })
    .strict()
    .parse(input);
  await currentActor(db, u, session, true);
  const row = await one(
    db,
    "select * from private.security_activity_reports where incident_id=$1 for update",
    [id],
  );
  ensure(row, 404, "Security report not found.");
  const prior = await one(
    db,
    "select * from private.security_activity_transitions where report_id=$1 and version=$2",
    [row.id, v.expected_version + 1],
  );
  if (prior) {
    ensure(
      prior.action === "resolve" &&
        prior.actor_id === u.id &&
        prior.public_note === v.public_note,
      409,
      "This security review changed. Refresh the queue.",
    );
    return { resolved: true, replayed: true };
  }
  ensure(
    row.status === "in_review" && row.version === v.expected_version,
    409,
    "Start the current review before resolving it.",
  );
  const updated = await one(
    db,
    "update private.security_activity_reports set status='resolved',version=version+1,public_note=$2,updated_at=clock_timestamp() where id=$1 returning *",
    [row.id, v.public_note],
  );
  await record(db, updated, "resolve", u.id, v.public_note);
  // This closes the review condition only. It does not certify the account is safe.
  await observeIncident(db, {
    kind: "ops.security_incident",
    sourceKey: `owner-report:${row.id}`,
    component: "security",
    revision: updated.version,
    failing: false,
  });
  return { resolved: true, replayed: false };
}
export async function securityActivityContext(db: DB, e: any, uid: string) {
  if (
    !securityActivityEvents.has(e.event_type) ||
    e.resource_type !== "security_activity_report" ||
    !e.recipient_ids?.includes(uid)
  )
    return null;
  const match = await one(
    db,
    `select 1 from private.outbox o where o.id=$1 and o.event_type=$2 and o.resource_type=$3 and o.resource_id=$4
  and o.actor_id is not distinct from $5::uuid and o.metadata=$6::jsonb and private.can_read_security_activity_notice(o.id,$7)`,
    [
      e.id,
      e.event_type,
      e.resource_type,
      e.resource_id,
      e.actor_id,
      e.metadata,
      uid,
    ],
  );
  if (!match) return null;
  const bodies: Record<string, string> = {
    "auth.activity_recognised":
      "You marked an account activity alert as recognised. You can still report it from account settings if that changes.",
    "auth.activity_reported":
      "Your account activity report was received for administrator review. Review your sign-ins and reset your password if needed. This report does not end sign-ins or change your password.",
    "auth.security_review_started":
      "An administrator started reviewing your account activity report. Check account settings for its current status.",
    "auth.security_review_resolved":
      "An administrator completed the review of your account activity report. Read their response in account settings. Review closure is not a guarantee that your account is secure.",
  };
  return { href: "/settings", body: bodies[e.event_type] };
}
export function securityActivityRoutes(app: Express) {
  app.get("/api/v1/me/security-activity", async (req, res) => {
    const u = user(req);
    const result = await transaction(async (db) => {
      await db.query(
        "set transaction isolation level repeatable read, read only",
      );
      return readAdminPage(
        db,
        {
          sql: `select e.id,e.created_at,coalesce(r.status,'unreviewed') status,coalesce(r.version,0) version,r.public_note,r.updated_at,e.created_at queue_time,''::text search_text
      from private.outbox e left join private.security_activity_reports r on r.id=e.id
      where e.event_type='auth.suspicious_session' and e.resource_type='profile' and e.resource_id=$3 and e.actor_id is null and e.recipient_ids=array[$3::uuid]
      and e.metadata->>'reason'='valid_password_after_failed_checks'`,
          parameters: [u.id],
          newest: true,
        },
        [["all", "Account activity"]],
        ["security-activity", u.id],
        req.query,
      );
    });
    res.json(result);
  });
  app.post("/api/v1/me/security-activity/:id/respond", async (req, res) => {
    const u = user(req),
      id = z.uuid().parse(req.params.id);
    res.json(
      await transaction((db) =>
        respondToActivity(db, u, req.authSessionId, id, req.body),
      ),
    );
  });
  app.post(
    "/api/v1/admin/incidents/:id/security-resolution",
    async (req, res) => {
      const u = admin(req),
        id = z.uuid().parse(req.params.id);
      res.json(
        await transaction((db) =>
          resolveSecurityReview(db, u, req.authSessionId, id, req.body),
        ),
      );
    },
  );
}
