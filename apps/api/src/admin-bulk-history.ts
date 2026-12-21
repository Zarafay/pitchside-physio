import type { Express } from "express";
import { z } from "zod";
import { admin } from "./auth.ts";
import { one, rows, transaction, AppError } from "./db.ts";
import { auditStaffRead } from "./staff-read-audit.ts";
const actions = [
  "flag",
  "award_badge",
  "revoke_badge",
  "suspend",
  "restore",
] as const;
const projection =
  "b.id operation_id,b.actor_id,p.full_name actor_name,b.created_at,b.result->>'action' action,(b.result->>'changed')::int changed,(b.result->>'skipped')::int skipped";
export function adminBulkHistoryRoutes(app: Express) {
  app.get("/api/v1/admin/users/bulk-history", async (req, res) => {
    const actor = admin(req),
      q = z
        .object({
          scope: z.enum(["all", "mine"]).default("all"),
          action: z.enum(["all", ...actions]).default("all"),
          page: z.coerce.number().int().min(1).max(10000).default(1),
        })
        .strict()
        .parse(req.query);
    const data = await transaction(async (db) => {
      await db.query(
        "set transaction isolation level repeatable read, read only",
      );
      const source =
        "from private.admin_bulk_actions b join public.profiles p on p.id=b.actor_id where b.result is not null and ($1='all' or b.actor_id=$2) and ($3='all' or b.result->>'action'=$3)";
      const params = [q.scope, actor.id, q.action];
      const total = (await one(db, `select count(*)::int n ${source}`, params))
        .n;
      const page = Math.min(q.page, Math.max(1, Math.ceil(total / 25)));
      const items = await rows(
        db,
        `select ${projection} ${source} order by b.created_at desc,b.actor_id,b.id limit 25 offset $4`,
        [...params, (page - 1) * 25],
      );
      return { items, total, page, page_size: 25 };
    });
    await auditStaffRead(
      actor,
      req.authSessionId,
      "admin_bulk_history",
      null,
      "admin",
    );
    res.setHeader("Cache-Control", "no-store");
    res.json(data);
  });
  app.get(
    "/api/v1/admin/users/bulk-history/:actor/:operation",
    async (req, res) => {
      const actor = admin(req),
        owner = z.uuid().parse(req.params.actor),
        id = z.uuid().parse(req.params.operation);
      const data = await transaction(async (db) => {
        await db.query(
          "set transaction isolation level repeatable read, read only",
        );
        const record = await one(
          db,
          `select ${projection},b.reason from private.admin_bulk_actions b join public.profiles p on p.id=b.actor_id where b.actor_id=$1 and b.id=$2 and b.result is not null`,
          [owner, id],
        );
        if (!record)
          throw new AppError(404, "Completed bulk action not found.");
        const results = await rows(
          db,
          `select item->>'user_id' user_id,item->>'outcome' outcome,p.full_name account_name,p.account_state,p.verification_status
    from private.admin_bulk_actions b cross join lateral jsonb_array_elements(b.result->'results') with ordinality as r(item,position)
    left join public.profiles p on p.id=(item->>'user_id')::uuid where b.actor_id=$1 and b.id=$2 order by position limit 50`,
          [owner, id],
        );
        return { ...record, results };
      });
      await auditStaffRead(
        actor,
        req.authSessionId,
        "admin_bulk_history",
        id,
        "admin",
      );
      res.setHeader("Cache-Control", "no-store");
      res.json(data);
    },
  );
}
