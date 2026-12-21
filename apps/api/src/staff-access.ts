import { staffInvitationRoutes } from "./staff-invitations.ts";
import type { Express } from "express";
import { z } from "zod";
import { admin } from "./auth.ts";
import { pool, one, ensure, transaction, type DB, AppError } from "./db.ts";
import { readAdminPage } from "./admin-page.ts";
import { auditStaffRead } from "./staff-read-audit.ts";

export async function staffAccessNoticeContext(db: DB, e: any, uid: string) {
  if (
    !(
      await one(
        db,
        "select private.can_read_staff_access_notice($1,$2) allowed",
        [e.id, uid],
      )
    )?.allowed
  )
    return null;
  return {
    href: "/settings",
    body: "Staff workspace access has changed. Sign in to review your current access. Authenticator verification is required for staff work. Contact support if you did not expect this change.",
  };
}
export function staffAccessRoutes(app: Express) {
  staffInvitationRoutes(app);
  app.get("/api/v1/admin/staff/:id", async (req, res) => {
    const u = admin(req);
    const id = z.uuid().parse(req.params.id);
    const row = await one(
      pool,
      `select p.id user_id,p.full_name,p.is_admin,p.account_state,p.verification_status,coalesce(s.revision,0) revision,coalesce(s.permissions,'{}') permissions from public.profiles p left join private.staff_access s on s.user_id=p.id where p.id=$1`,
      [id],
    );
    ensure(row, 404, "Account not found.");
    await auditStaffRead(u, req.authSessionId, "staff_access", id, "admin");
    res.json(row);
  });
  app.get("/api/v1/admin/staff/:id/history", async (req, res) => {
    const u = admin(req),
      id = z.uuid().parse(req.params.id);
    const result = await transaction(async (db) => {
      await db.query(
        "set transaction isolation level repeatable read, read only",
      );
      return readAdminPage(
        db,
        {
          sql: "select id,revision,permissions,reason,created_at,created_at queue_time,''::text search_text from private.staff_access_changes where user_id=$3",
          parameters: [id],
          newest: true,
        },
        [["all", "Access changes"]],
        ["staff-access", id, u.id],
        req.query,
      );
    });
    await auditStaffRead(
      u,
      req.authSessionId,
      "staff_access_history",
      id,
      "admin",
    );
    res.json(result);
  });
  app.post("/api/v1/admin/staff/:id", async (req, res) => {
    const u = admin(req),
      id = z.uuid().parse(req.params.id);
    const v = z
      .object({
        expected_revision: z.number().int().min(0).max(2147483646),
        permissions: z
          .array(z.enum(["support", "verification", "finance"]))
          .max(3)
          .refine(
            (x) => new Set(x).size === x.length,
            "Duplicate permissions are not allowed.",
          ),
        reason: z.enum(["role_assignment", "role_change", "access_removed"]),
      })
      .strict()
      .parse(req.body);
    try {
      const result = await transaction((db) =>
        one(
          db,
          "select private.change_staff_access($1,$2,$3,$4,$5,$6) result",
          [
            id,
            u.id,
            req.authSessionId,
            v.expected_revision,
            v.permissions,
            v.reason,
          ],
        ),
      );
      res.json(result.result);
    } catch (e: any) {
      if (e.code === "40001")
        throw new AppError(409, "Staff access changed. Refresh before saving.");
      if (e.code === "42501")
        throw new AppError(403, "Current administrator verification required.");
      if (e.code === "23514")
        throw new AppError(
          409,
          "Choose an active non-administrator account and a different access setting.",
        );
      throw e;
    }
  });
}
