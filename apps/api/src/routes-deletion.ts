import { auditStaffRead } from "./staff-read-audit.ts";
import { closurePolicy, startAccountClosure } from "./account-closure.ts";
import type { Express } from "express";
import { z } from "zod";
import { user, admin } from "./auth.ts";
import { pool, one, rows, ensure, transaction } from "./db.ts";
import { confirmPassword } from "./confirm-password.ts";
import { audit, emit, admins } from "./events.ts";
import { deletionHolds } from "./deletion-requests.ts";
const proof = z.object({ password: z.string().min(1).max(256) }).strict();
const visible =
  "id,status,version,created_at,updated_at,review_due_at,public_note,ready_until,retention_policy";
export function deletionRoutes(app: Express) {
  app.get("/api/v1/me/deletion", async (req, res) => {
    const u = user(req);
    const r = await one(
      pool,
      `select ${visible} from private.deletion_requests where user_id=$1 order by created_at desc,id desc limit 1`,
      [u.id],
    );
    res.json({
      request: r ?? null,
      closure_policy: closurePolicy,
      ...(await deletionHolds(pool, u.id)),
    });
  });
  app.post("/api/v1/me/deletion", async (req, res) => {
    const u = user(req),
      v = proof
        .extend({ acknowledge: z.literal(true) })
        .strict()
        .parse(req.body);
    await confirmPassword(u, v.password);
    const r = await transaction(async (db) => {
      await db.query(
        "select pg_advisory_xact_lock(hashtextextended('deletion-request:'||$1,0))",
        [u.id],
      );
      const active = await one(
        db,
        "select id from public.profiles where id=$1 and verification_status<>'suspended' for share",
        [u.id],
      );
      ensure(active, 403, "Account access changed.");
      const existing = await one(
        db,
        `select ${visible} from private.deletion_requests where user_id=$1 and status<>'cancelled'`,
        [u.id],
      );
      if (existing) return existing;
      const next = await one(
        db,
        `insert into private.deletion_requests(user_id) values($1) returning ${visible}`,
        [u.id],
      );
      await audit(db, u.id, "account.deletion_requested", next.id);
      await emit(
        db,
        "account.deletion_requested",
        "deletion_request",
        next.id,
        u.id,
        [u.id, ...(await admins(db))],
        { version: next.version },
      );
      return next;
    });
    res.status(201).json(r);
  });
  app.post("/api/v1/me/deletion/:id/cancel", async (req, res) => {
    const u = user(req),
      id = z.uuid().parse(req.params.id),
      v = proof.parse(req.body);
    ensure(
      await one(
        pool,
        "select 1 from private.deletion_requests where id=$1 and user_id=$2",
        [id, u.id],
      ),
      404,
      "Deletion request not found.",
    );
    await confirmPassword(u, v.password);
    await transaction(async (db) => {
      const r = await one(
        db,
        "select * from private.deletion_requests where id=$1 and user_id=$2 for update",
        [id, u.id],
      );
      ensure(r, 404, "Deletion request not found.");
      if (r.status === "cancelled") return;
      ensure(
        !["closing", "closed"].includes(r.status),
        409,
        "Account closure has already started.",
      );
      await db.query(
        "update private.deletion_requests set status='cancelled',version=version+1,updated_at=clock_timestamp() where id=$1",
        [id],
      );
      await audit(db, u.id, "account.deletion_cancelled", id);
      await emit(
        db,
        "account.deletion_cancelled",
        "deletion_request",
        id,
        u.id,
        [u.id, ...(await admins(db))],
        { version: r.version + 1 },
      );
    });
    res.json({ ok: true });
  });
  app.post("/api/v1/me/deletion/:id/confirm", async (req, res) => {
    const u = user(req),
      id = z.uuid().parse(req.params.id);
    const v = proof
      .extend({
        version: z.number().int().positive(),
        acknowledge_retention: z.literal(true),
        confirmation: z.literal("CLOSE"),
      })
      .strict()
      .parse(req.body);
    ensure(
      await one(
        pool,
        "select 1 from private.deletion_requests where id=$1 and user_id=$2",
        [id, u.id],
      ),
      404,
      "Deletion request not found.",
    );
    await confirmPassword(u, v.password);
    const result = await startAccountClosure(u.id, id, v.version);
    res.clearCookie("ps_access", { path: "/" });
    res.clearCookie("ps_refresh", { path: "/api/auth" });
    res.status(202).json(result);
  });
  app.post("/api/v1/admin/deletion-requests/:id/retry", async (req, res) => {
    const u = admin(req),
      id = z.uuid().parse(req.params.id),
      v = z
        .object({ reason: z.string().trim().min(10).max(500) })
        .strict()
        .parse(req.body);
    await transaction(async (db) => {
      const c = await one(
        db,
        "select * from private.account_closures where request_id=$1 for update",
        [id],
      );
      ensure(
        c?.status === "failed",
        409,
        "Only failed closure cleanup can be retried.",
      );
      const r = await one(
        db,
        "select * from private.deletion_requests where id=$1 for update",
        [id],
      );
      ensure(r?.status === "closing", 409, "Closure state changed.");
      await db.query(
        "update private.account_closures set status='queued',attempts=0,next_attempt_at=clock_timestamp(),error_code=null where request_id=$1",
        [id],
      );
      await audit(db, u.id, "account.closure_retry_requested", id, {
        reason: v.reason,
      });
      await emit(
        db,
        "account.closure_started",
        "deletion_request",
        id,
        u.id,
        [c.user_id, ...(await admins(db))],
        { version: r.version },
      );
    });
    res.json({ ok: true });
  });
  app.get("/api/v1/admin/deletion-requests", async (req, res) => {
    const u = admin(req);
    const q = z
      .object({
        filter: z
          .enum(["active", "overdue", "cancelled", "closed", "all"])
          .default("active"),
        page: z.coerce.number().int().min(1).max(10000).default(1),
      })
      .strict()
      .parse(req.query);
    const where =
      q.filter === "active"
        ? "r.status not in ('cancelled','closed')"
        : q.filter === "overdue"
          ? "r.status not in ('cancelled','closed','closing') and r.review_due_at<=clock_timestamp()"
          : q.filter === "cancelled"
            ? "r.status='cancelled'"
            : q.filter === "closed"
              ? "r.status='closed'"
              : "true";
    const items = await rows(
      pool,
      `select r.*,p.full_name,p.email,c.status cleanup_status,c.attempts cleanup_attempts,c.error_code cleanup_error,c.retention_report from private.deletion_requests r join public.profiles p on p.id=r.user_id left join private.account_closures c on c.request_id=r.id where ${where} order by r.review_due_at,r.id limit 20 offset $1`,
      [(q.page - 1) * 20],
    );
    for (const item of items)
      item.holds = await deletionHolds(pool, item.user_id);
    const total = (await one(
      pool,
      `select count(*)::int n from private.deletion_requests r where ${where}`,
    ))!.n;
    await auditStaffRead(
      u,
      req.authSessionId,
      "admin_privacy_queue",
      null,
      "admin",
    );
    res.json({
      items,
      total,
      page: q.page,
      page_size: 20,
    });
  });
  app.post("/api/v1/admin/deletion-requests/:id/review", async (req, res) => {
    const u = admin(req),
      id = z.uuid().parse(req.params.id),
      v = z
        .object({
          version: z.number().int().positive(),
          status: z.enum(["reviewing", "held", "ready"]),
          acknowledge_retention: z.boolean().optional(),
          public_note: z.string().trim().min(5).max(500),
          internal_note: z.string().trim().min(5).max(2000),
          review_in_days: z.number().int().min(1).max(30),
        })
        .strict()
        .parse(req.body);
    await transaction(async (db) => {
      const r = await one(
        db,
        "select * from private.deletion_requests where id=$1 for update",
        [id],
      );
      ensure(r, 404, "Deletion request not found.");
      ensure(
        r.user_id !== u.id,
        403,
        "Another administrator must review your request.",
      );
      ensure(
        ["requested", "reviewing", "held", "ready"].includes(r.status) &&
          r.version === v.version,
        409,
        "This request changed. Refresh before reviewing.",
      );
      if (v.status === "ready") {
        ensure(
          v.acknowledge_retention === true,
          400,
          "Acknowledge the provisional retention policy.",
        );
        const p = await one(
          db,
          "select account_state,verification_status from public.profiles where id=$1 for share",
          [r.user_id],
        );
        ensure(
          p?.account_state === "active" &&
            p.verification_status !== "suspended",
          409,
          "Account access changed.",
        );
        const holds = await deletionHolds(db, r.user_id);
        ensure(
          Object.values(holds.counts).every((n) => Number(n) === 0),
          409,
          "Resolve outstanding responsibilities first.",
        );
      }
      await db.query(
        "update private.deletion_requests set status=$2,version=version+1,public_note=$3,internal_note=$4,reviewed_by=$5,review_due_at=clock_timestamp()+make_interval(days=>$6),ready_until=case when $2='ready' then clock_timestamp()+make_interval(days=>$6) else null end,retention_policy=case when $2='ready' then 'local-provisional-v1' else null end,updated_at=clock_timestamp() where id=$1",
        [id, v.status, v.public_note, v.internal_note, u.id, v.review_in_days],
      );
      await audit(db, u.id, "account.deletion_review_updated", id, {
        status: v.status,
        review_in_days: v.review_in_days,
      });
      await emit(
        db,
        v.status === "ready"
          ? "account.closure_ready"
          : "account.deletion_review_updated",
        "deletion_request",
        id,
        u.id,
        [r.user_id],
        { version: r.version + 1 },
      );
    });
    res.json({ ok: true });
  });
}
