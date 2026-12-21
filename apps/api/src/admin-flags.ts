import { recordFlagNotice } from "./flag-notifications.ts";
import type { Express } from "express";
import { z } from "zod";
import { admin } from "./auth.ts";
import { pool, one, rows, transaction, ensure, type DB } from "./db.ts";
import { uuid } from "./domain.ts";
import { audit } from "./events.ts";
import { auditStaffRead } from "./staff-read-audit.ts";
const reason = z.string().trim().min(10).max(2000);
async function lockAdminAuthority(
  db: DB,
  actorId: string,
  sessionId: string | undefined,
) {
  const p = await one(
    db,
    "select is_admin,account_state,verification_status from public.profiles where id=$1 for share",
    [actorId],
  );
  const session = await one(
    db,
    "select * from private.active_auth_session($1,$2)",
    [sessionId, actorId],
  );
  ensure(
    p?.is_admin &&
      p.account_state === "active" &&
      p.verification_status !== "suspended" &&
      session?.aal === "aal2" &&
      session.factor_status === "verified",
    403,
    "Current administrator verification required.",
  );
}
const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((v) => {
    const d = new Date(v + "T00:00:00Z");
    return (
      Number(v.slice(0, 4)) >= 1 &&
      Number.isFinite(+d) &&
      d.toISOString().slice(0, 10) === v
    );
  }, "Invalid calendar date");
const query = z
  .object({
    state: z.enum(["open", "resolved", "all"]).default("open"),
    severity: z.enum(["all", "low", "medium", "high"]).default("all"),
    assignment: z
      .enum(["all", "mine", "unassigned", "unavailable"])
      .default("all"),
    due: z.enum(["all", "overdue", "today", "none"]).default("all"),
    q: z.string().trim().max(160).default(""),
    flag: uuid.optional(),
    page: z.coerce.number().int().min(1).max(10000).default(1),
  })
  .strict();
const source = `from private.moderation_flags f left join public.profiles p on p.id=f.user_id left join public.jobs j on j.id=f.job_id left join public.profiles a on a.id=f.assigned_to`;
const eligible = `coalesce(a.is_admin and a.account_state='active' and a.verification_status<>'suspended',false)`;
const where = `where ($1='all' or f.state=$1) and ($2='all' or f.severity=$2)
 and ($3='all' or ($3='mine' and f.assigned_to=$4) or ($3='unassigned' and f.assigned_to is null) or ($3='unavailable' and f.assigned_to is not null and not ${eligible}))
 and ($5='all' or ($5='none' and f.due_on is null) or (f.state='open' and (($5='overdue' and f.due_on<(now() at time zone 'Europe/Dublin')::date) or ($5='today' and f.due_on=(now() at time zone 'Europe/Dublin')::date))))
 and ($6='' or concat(coalesce(p.full_name,j.title),' ',f.reason,' ',f.id::text) ilike $7)
 and ($8::uuid is null or f.id=$8)`;
export async function readAdminFlags(input: unknown, actorId: string) {
  const v = query.parse(input);
  const values = [
    v.state,
    v.severity,
    v.assignment,
    actorId,
    v.due,
    v.q,
    `%${v.q.replace(/[\\%_]/g, "\\$&")}%`,
    v.flag ?? null,
  ];
  return transaction(async (db) => {
    await db.query(
      "set transaction isolation level repeatable read, read only",
    );
    const total = (
      await one(db, `select count(*)::int n ${source} ${where}`, values)
    ).n;
    const page = Math.min(v.page, Math.max(1, Math.ceil(total / 25)));
    const items = await rows(
      db,
      `select f.*,to_char(f.due_on,'YYYY-MM-DD') due_on,coalesce(p.full_name,j.title) subject,a.full_name assignee_name,${eligible} assignee_available,
      f.state='open' and f.due_on<(now() at time zone 'Europe/Dublin')::date overdue ${source} ${where} order by f.created_at desc,f.id desc limit 25 offset $9`,
      [...values, (page - 1) * 25],
    );
    return { items, total, page, page_size: 25, actor_id: actorId };
  });
}
export function adminFlagRoutes(app: Express) {
  for (const path of ["/api/v1/admin/flags", "/api/v1/admin/flags/queue"])
    app.get(path, async (req, res) => {
      const actor = admin(req),
        result = await readAdminFlags(req.query, actor.id);
      await auditStaffRead(
        actor,
        req.authSessionId,
        "admin_flags",
        null,
        "admin",
      );
      res.setHeader("Cache-Control", "no-store");
      res.json(path.endsWith("/queue") ? result : result.items);
    });
  app.get("/api/v1/admin/flags/assignees", async (req, res) => {
    const actor = admin(req);
    const people = await rows(
      pool,
      "select id,full_name from public.profiles where is_admin and account_state='active' and verification_status<>'suspended' order by full_name,id limit 500",
    );
    await auditStaffRead(
      actor,
      req.authSessionId,
      "admin_flag_assignees",
      null,
      "admin",
    );
    res.setHeader("Cache-Control", "no-store");
    res.json(people);
  });
  app.get("/api/v1/admin/flags/:id/history", async (req, res) => {
    const actor = admin(req),
      id = uuid.parse(req.params.id);
    ensure(
      await one(pool, "select id from private.moderation_flags where id=$1", [
        id,
      ]),
      404,
      "Flag not found",
    );
    const history = await rows(
      pool,
      "select a.id,a.event,a.created_at,a.detail,p.full_name actor_name from private.audit a left join public.profiles p on p.id=a.actor_id where a.resource_id=$1 and a.event like 'moderation.flag_%' order by a.created_at desc,a.id desc limit 50",
      [id],
    );
    await auditStaffRead(
      actor,
      req.authSessionId,
      "admin_flag_history",
      id,
      "admin",
    );
    res.setHeader("Cache-Control", "no-store");
    res.json(history);
  });
  app.post("/api/v1/admin/flags", async (req, res) => {
    const actor = admin(req),
      v = z
        .object({
          kind: z.enum(["user", "job"]),
          target: uuid,
          severity: z.enum(["low", "medium", "high"]),
          reason,
        })
        .strict()
        .parse(req.body);
    const item = await transaction(async (db) => {
      await lockAdminAuthority(db, actor.id, req.authSessionId);
      ensure(
        await one(
          db,
          `select id from public.${v.kind === "user" ? "profiles" : "jobs"} where id=$1 for share`,
          [v.target],
        ),
        404,
        "Account or job not found",
      );
      const f = await one(
        db,
        "insert into private.moderation_flags(user_id,job_id,severity,reason,actor_id) values($1,$2,$3,$4,$5) returning *",
        [
          v.kind === "user" ? v.target : null,
          v.kind === "job" ? v.target : null,
          v.severity,
          v.reason,
          actor.id,
        ],
      );
      await audit(db, actor.id, "moderation.flag_created", f.id, {
        target: v.target,
        kind: v.kind,
        severity: v.severity,
      });
      return f;
    });
    res.status(201).json(item);
  });
  app.post("/api/v1/admin/flags/:id/review", async (req, res) => {
    const actor = admin(req),
      id = uuid.parse(req.params.id),
      v = z
        .object({
          version: z.number().int().positive(),
          assigned_to: uuid.nullable(),
          due_on: day.nullable(),
          severity: z.enum(["low", "medium", "high"]),
          reason,
        })
        .strict()
        .parse(req.body);
    const result = await transaction(async (db) => {
      await lockAdminAuthority(db, actor.id, req.authSessionId);
      const f = await one(
        db,
        "select * from private.moderation_flags where id=$1 for update",
        [id],
      );
      ensure(f?.state === "open", 409, "Flag is missing or already resolved");
      ensure(
        f.version === v.version,
        409,
        "Flag changed. Refresh before saving your review plan.",
      );
      const assignee = v.assigned_to
        ? await one(
            db,
            "select id,full_name from public.profiles where id=$1 and is_admin and account_state='active' and verification_status<>'suspended' for share",
            [v.assigned_to],
          )
        : null;
      ensure(
        !v.assigned_to || assignee,
        409,
        "Choose an active administrator or leave unassigned.",
      );
      const updated = await one(
        db,
        "update private.moderation_flags set assigned_to=$2,due_on=$3,severity=$4,version=version+1,updated_at=now() where id=$1 returning *",
        [id, v.assigned_to, v.due_on, v.severity],
      );
      await audit(db, actor.id, "moderation.flag_review_planned", id, {
        reason: v.reason,
        assigned_to: v.assigned_to,
        assignee_name: assignee?.full_name ?? null,
        due_on: v.due_on,
        severity: v.severity,
        previous_assigned_to: f.assigned_to,
        version: updated.version,
      });
      if (f.assigned_to && f.assigned_to !== v.assigned_to)
        await recordFlagNotice(
          db,
          updated,
          "moderation.flag_unassigned",
          actor.id,
          [f.assigned_to],
          f.assigned_to,
        );
      await recordFlagNotice(
        db,
        updated,
        f.assigned_to !== v.assigned_to
          ? "moderation.flag_assigned"
          : "moderation.flag_review_updated",
        actor.id,
        [v.assigned_to],
      );
      return { version: updated.version };
    });
    res.json(result);
  });
  app.post("/api/v1/admin/flags/:id/resolve", async (req, res) => {
    const actor = admin(req),
      id = uuid.parse(req.params.id),
      v = z
        .object({ version: z.number().int().positive(), reason })
        .strict()
        .parse(req.body);
    await transaction(async (db) => {
      await lockAdminAuthority(db, actor.id, req.authSessionId);
      const f = await one(
        db,
        "update private.moderation_flags set state='resolved',resolution=$2,resolved_at=now(),resolved_by=$3,version=version+1,updated_at=now() where id=$1 and state='open' and version=$4 returning *",
        [id, v.reason, actor.id, v.version],
      );
      ensure(
        f,
        409,
        "Flag changed or is already resolved. Refresh before deciding.",
      );
      await audit(db, actor.id, "moderation.flag_resolved", id, {
        reason: v.reason,
        version: v.version + 1,
      });
      await recordFlagNotice(db, f, "moderation.flag_resolved", actor.id, [
        f.assigned_to,
        f.actor_id,
      ]);
    });
    res.json({ resolved: true });
  });
}
