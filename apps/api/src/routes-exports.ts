import type { Express } from "express";
import { z } from "zod";
import { user, type User } from "./auth.ts";
import { pool, one, rows, ensure, transaction, type DB } from "./db.ts";
import { confirmPassword } from "./confirm-password.ts";
import { buildAccountExport } from "./account-export.ts";
import { audit, emit } from "./events.ts";
const proof = z.object({ password: z.string().min(1).max(256) }).strict();
async function active(db: DB, u: User) {
  const p = await one(
    db,
    "select email,verification_status from public.profiles where id=$1 for share",
    [u.id],
  );
  ensure(
    p &&
      p.verification_status !== "suspended" &&
      p.email.toLowerCase() === u.auth_email,
    403,
    "Account access changed. Sign in again.",
  );
}
const receipt = "id,created_at,expires_at,size_bytes,sha256";
export function exportRoutes(app: Express) {
  app.get("/api/v1/me/exports", async (req, res) => {
    const u = user(req);
    res.json(
      await rows(
        pool,
        `select ${receipt} from private.account_exports where user_id=$1 and payload is not null and expires_at>clock_timestamp() order by created_at desc limit 1`,
        [u.id],
      ),
    );
  });
  app.post("/api/v1/me/exports", async (req, res) => {
    const u = user(req),
      v = proof.extend({ request_key: z.uuid() }).strict().parse(req.body);
    await confirmPassword(u, v.password);
    const result = await transaction(async (db) => {
      await db.query(
        "select pg_advisory_xact_lock(hashtextextended('account-export:'||$1,0))",
        [u.id],
      );
      await active(db, u);
      const previous = await one(
        db,
        `select ${receipt},payload is not null and expires_at>clock_timestamp() available from private.account_exports where user_id=$1 and request_key=$2`,
        [u.id, v.request_key],
      );
      if (previous) {
        ensure(
          previous.available,
          410,
          "This export expired. Prepare a new one.",
        );
        const { available, ...safe } = previous;
        return safe;
      }
      await db.query("set local statement_timeout='10s'");
      const archive = await buildAccountExport(db, u.id);
      await db.query(
        "update private.account_exports set payload=null where user_id=$1 and payload is not null",
        [u.id],
      );
      const ready = await one(
        db,
        `insert into private.account_exports(user_id,request_key,payload,sha256,size_bytes) values($1,$2,$3,$4,$5) returning ${receipt}`,
        [
          u.id,
          v.request_key,
          archive.payload,
          archive.sha256,
          archive.size_bytes,
        ],
      );
      await audit(db, u.id, "account.export_prepared", ready.id);
      await emit(db, "account.export_ready", "account_export", ready.id, u.id, [
        u.id,
      ]);
      return ready;
    });
    res.status(201).json(result);
  });
  app.post("/api/v1/me/exports/:id/download", async (req, res) => {
    const u = user(req),
      id = z.uuid().parse(req.params.id),
      v = proof.parse(req.body);
    ensure(
      await one(
        pool,
        "select 1 from private.account_exports where id=$1 and user_id=$2",
        [id, u.id],
      ),
      404,
      "Export not found.",
    );
    await confirmPassword(u, v.password);
    const archive = await transaction(async (db) => {
      await active(db, u);
      const x = await one(
        db,
        "select *,expires_at>clock_timestamp() current from private.account_exports where id=$1 and user_id=$2 for share",
        [id, u.id],
      );
      ensure(x, 404, "Export not found.");
      ensure(
        x.payload && x.current,
        410,
        "This export expired. Prepare a new one.",
      );
      await audit(db, u.id, "account.export_downloaded", id);
      return x;
    });
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="pitchside-account-export.json"',
    );
    res.setHeader("Cache-Control", "no-store");
    res.type("application/json").send(archive.payload);
  });
}
