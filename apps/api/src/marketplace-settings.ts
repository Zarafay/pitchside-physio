import type { Express } from "express";
import { z } from "zod";
import { provisionalPolicy } from "@pitchside/contracts/policies";
import { admin } from "./auth.ts";
import { one, rows, pool, transaction, ensure, type DB } from "./db.ts";
import { audit } from "./events.ts";
import { auditStaffRead } from "./staff-read-audit.ts";
export const marketplaceValues = z
  .object({
    fixturePlatformFeeMinor: z.number().int().min(0).max(50000),
    advertPriceMinor: z.number().int().min(100).max(100000),
    advertDurationDays: z.number().int().min(1).max(365),
    reservationMinutes: z.number().int().min(5).max(60),
  })
  .strict();
const reason = z.string().trim().min(10).max(2000);
export async function readMarketplacePolicy(db: DB = pool) {
  const row = await one(
    db,
    "select revision,values,effective_at from private.marketplace_setting_versions where cancelled_at is null and effective_at<=now() order by effective_at desc,revision desc limit 1",
  );
  ensure(row, 503, "Marketplace settings are unavailable.");
  return {
    ...provisionalPolicy,
    ...marketplaceValues.parse(row.values),
    version:
      row.revision === 0
        ? provisionalPolicy.version
        : `marketplace-v${row.revision}`,
    revision: row.revision,
    effective_at: row.effective_at,
  };
}
function publicPolicy(p: any) {
  return {
    version: p.version,
    revision: p.revision,
    effective_at: p.effective_at,
    currency: p.currency,
    approvedForLaunch: false,
    fixturePlatformFeeMinor: p.fixturePlatformFeeMinor,
    advertPriceMinor: p.advertPriceMinor,
    advertDurationDays: p.advertDurationDays,
    reservationMinutes: p.reservationMinutes,
  };
}
export function marketplaceSettingsRoutes(app: Express) {
  app.get("/api/v1/marketplace-policy", async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(publicPolicy(await readMarketplacePolicy()));
  });
  app.get("/api/v1/admin/marketplace-settings", async (req, res) => {
    const actor = admin(req);
    const result = await transaction(async (db) => {
      await db.query(
        "set transaction isolation level repeatable read, read only",
      );
      const settings = await one(
        db,
        "select * from private.marketplace_settings where id",
      );
      const history = await rows(
        db,
        "select revision,values,effective_at,created_at,cancelled_at from private.marketplace_setting_versions order by revision desc limit 30",
      );
      const next = await one(
        db,
        "select revision,values,effective_at from private.marketplace_setting_versions where cancelled_at is null and effective_at>now() order by effective_at,revision limit 1",
      );
      return {
        ...settings,
        active: publicPolicy(await readMarketplacePolicy(db)),
        next: next ?? null,
        history,
      };
    });
    await auditStaffRead(
      actor,
      req.authSessionId,
      "admin_marketplace_settings",
      null,
      "admin",
    );
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  });
  app.post("/api/v1/admin/marketplace-settings", async (req, res) => {
    const actor = admin(req),
      v = z
        .object({
          revision: z.number().int().nonnegative(),
          values: marketplaceValues,
          action: z.enum(["draft", "publish"]),
          effective_at: z.iso.datetime().optional(),
          reason,
        })
        .strict()
        .parse(req.body);
    const result = await transaction(async (db) => {
      const current = await one(
        db,
        "select * from private.marketplace_settings where id for update",
      );
      ensure(
        current.revision === v.revision,
        409,
        "Settings changed in another session. Refresh before saving.",
      );
      if (v.action === "publish") {
        ensure(
          !(await one(
            db,
            "select revision from private.marketplace_setting_versions where cancelled_at is null and effective_at>now()",
          )),
          409,
          "Cancel the scheduled change before publishing another version.",
        );
        if (v.effective_at) {
          const check = await one(
            db,
            "select $1::timestamptz>=now()+interval '1 minute' and $1::timestamptz<=now()+interval '90 days' valid",
            [v.effective_at],
          );
          ensure(
            check.valid,
            400,
            "Schedule between one minute and 90 days from now, or choose Apply now.",
          );
        }
      }
      const saved = await one(
        db,
        "update private.marketplace_settings set revision=revision+1,draft=$1,updated_at=now() where id returning revision",
        [v.values],
      );
      if (v.action === "publish")
        await db.query(
          "insert into private.marketplace_setting_versions(revision,values,effective_at,actor_id) values($1,$2,coalesce($3::timestamptz,now()),$4)",
          [saved.revision, v.values, v.effective_at ?? null, actor.id],
        );
      await audit(db, actor.id, `marketplace_settings.${v.action}`, null, {
        revision: saved.revision,
        values: v.values,
        effective_at: v.effective_at ?? "immediate",
        reason: v.reason,
      });
      return saved;
    });
    res.json(result);
  });
  app.post("/api/v1/admin/marketplace-settings/cancel", async (req, res) => {
    const actor = admin(req),
      v = z
        .object({
          revision: z.number().int().nonnegative(),
          scheduled_revision: z.number().int().positive(),
          reason,
        })
        .strict()
        .parse(req.body);
    await transaction(async (db) => {
      const current = await one(
        db,
        "select revision from private.marketplace_settings where id for update",
      );
      ensure(
        current.revision === v.revision,
        409,
        "Settings changed. Refresh before cancelling.",
      );
      const cancelled = await one(
        db,
        "update private.marketplace_setting_versions set cancelled_at=now() where revision=$1 and effective_at>now() and cancelled_at is null returning revision",
        [v.scheduled_revision],
      );
      ensure(
        cancelled,
        409,
        "Scheduled version is missing or has already taken effect.",
      );
      await db.query(
        "update private.marketplace_settings set revision=revision+1,updated_at=now() where id",
      );
      await audit(db, actor.id, "marketplace_settings.cancelled", null, {
        scheduled_revision: v.scheduled_revision,
        reason: v.reason,
      });
    });
    res.json({ cancelled: true });
  });
}
