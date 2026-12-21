import type { Express } from "express";
import { z } from "zod";
import { admin, signedInUser } from "./auth.ts";
import { pool, one, rows, transaction, AppError } from "./db.ts";
import { auditStaffRead } from "./staff-read-audit.ts";
const stateSQL = `case when i.status='pending' and i.expires_at<=clock_timestamp() then 'expired' when i.status='pending' and not exists(select 1 from public.profiles p where p.id=i.inviter_id and p.is_admin and p.account_state='active' and p.verification_status<>'suspended') then 'unavailable' else i.status end`;
async function mutation(fn: () => Promise<any>) {
  try {
    return await fn();
  } catch (e: any) {
    if (e.code === "40001" || e.code === "23505")
      throw new AppError(
        409,
        e.code === "23505" ? "A pending invitation already exists." : e.message,
      );
    if (e.code === "42501")
      throw new AppError(
        403,
        "Current verified access to this invitation is required.",
      );
    if (e.code === "23514") throw new AppError(409, e.message);
    if (e.code === "P0002") throw new AppError(404, "Invitation not found.");
    throw e;
  }
}
export function staffInvitationRoutes(app: Express) {
  app.get("/api/v1/admin/staff-invitations", async (req, res) => {
    const actor = admin(req),
      q = z
        .object({
          state: z
            .enum([
              "all",
              "pending",
              "accepted",
              "declined",
              "revoked",
              "expired",
              "unavailable",
            ])
            .default("pending"),
          page: z.coerce.number().int().min(1).max(10000).default(1),
        })
        .strict()
        .parse(req.query);
    const result = await transaction(async (db) => {
      await db.query(
        "set transaction isolation level repeatable read, read only",
      );
      const source = `from private.staff_invitations i where ($1='all' or (${stateSQL})=$1)`;
      const total = (
        await one(db, `select count(*)::int n ${source}`, [q.state])
      ).n;
      const page = Math.min(q.page, Math.max(1, Math.ceil(total / 25)));
      const items = await rows(
        db,
        `select i.*,${stateSQL} effective_status ${source} order by i.created_at desc,i.id desc limit 25 offset $2`,
        [q.state, (page - 1) * 25],
      );
      return { items, total, page, page_size: 25 };
    });
    await auditStaffRead(
      actor,
      req.authSessionId,
      "admin_staff_invitations",
      null,
      "admin",
    );
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  });
  app.get("/api/v1/admin/staff-invitations/:id/history", async (req, res) => {
    const actor = admin(req),
      id = z.uuid().parse(req.params.id),
      page = z.coerce
        .number()
        .int()
        .min(1)
        .max(10000)
        .parse(req.query.page ?? 1);
    const result = await transaction(async (db) => {
      await db.query(
        "set transaction isolation level repeatable read, read only",
      );
      if (
        !(await one(
          db,
          "select id from private.staff_invitations where id=$1",
          [id],
        ))
      )
        throw new AppError(404, "Invitation not found.");
      const total = (
        await one(
          db,
          "select count(*)::int n from private.staff_invitation_history where invitation_id=$1",
          [id],
        )
      ).n;
      const current = Math.min(page, Math.max(1, Math.ceil(total / 25)));
      const items = await rows(
        db,
        "select h.id,h.revision,h.action,h.reason,h.created_at,p.full_name actor_name from private.staff_invitation_history h left join public.profiles p on p.id=h.actor_id where h.invitation_id=$1 order by h.revision desc limit 25 offset $2",
        [id, (current - 1) * 25],
      );
      return { items, total, page: current, page_size: 25 };
    });
    await auditStaffRead(
      actor,
      req.authSessionId,
      "admin_staff_invitations",
      id,
      "admin",
    );
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  });
  app.post("/api/v1/admin/staff-invitations", async (req, res) => {
    const actor = admin(req),
      v = z
        .object({
          request_id: z.uuid(),
          email: z.string().trim().toLowerCase().email().max(254),
          permissions: z
            .array(z.enum(["support", "verification", "finance"]))
            .min(1)
            .max(3)
            .refine((v) => new Set(v).size === v.length),
          reason: z.string().trim().min(10).max(2000),
        })
        .strict()
        .parse(req.body);
    const result = await mutation(() =>
      transaction((db) =>
        one(
          db,
          "select private.create_staff_invitation($1,$2,$3,$4,$5,$6) result",
          [
            v.request_id,
            actor.id,
            req.authSessionId,
            v.email,
            v.permissions,
            v.reason,
          ],
        ),
      ),
    );
    res.setHeader("Cache-Control", "no-store");
    res.status(201).json(result.result);
  });
  for (const action of ["resent", "revoked"])
    app.post(
      `/api/v1/admin/staff-invitations/:id/${action}`,
      async (req, res) => {
        const actor = admin(req),
          id = z.uuid().parse(req.params.id),
          v = z
            .object({
              revision: z.number().int().positive(),
              reason: z.string().trim().min(10).max(2000),
            })
            .strict()
            .parse(req.body);
        const result = await mutation(() =>
          transaction((db) =>
            one(
              db,
              "select private.respond_staff_invitation($1,$2,$3,$4,$5,$6) result",
              [id, actor.id, req.authSessionId, v.revision, action, v.reason],
            ),
          ),
        );
        res.setHeader("Cache-Control", "no-store");
        res.json(result.result);
      },
    );
  app.get("/api/v1/me/staff-invitations", async (req, res) => {
    const actor = signedInUser(req);
    const q = z
      .object({ page: z.coerce.number().int().min(1).max(10000).default(1) })
      .strict()
      .parse(req.query);
    const result = await mutation(() =>
      one(pool, "select private.read_own_staff_invitations($1,$2,$3) result", [
        actor.id,
        req.authSessionId,
        q.page,
      ]),
    );
    res.setHeader("Cache-Control", "no-store");
    res.json(result.result);
  });
  for (const action of ["accepted", "declined"])
    app.post(`/api/v1/me/staff-invitations/:id/${action}`, async (req, res) => {
      const actor = signedInUser(req),
        id = z.uuid().parse(req.params.id),
        v = z
          .object({ revision: z.number().int().positive() })
          .strict()
          .parse(req.body);
      const result = await mutation(() =>
        transaction((db) =>
          one(
            db,
            "select private.respond_staff_invitation($1,$2,$3,$4,$5,null) result",
            [id, actor.id, req.authSessionId, v.revision, action],
          ),
        ),
      );
      res.setHeader("Cache-Control", "no-store");
      res.json({
        id: result.result.id,
        status: result.result.status,
        revision: result.result.revision,
        permissions: result.result.permissions,
      });
    });
}
