import type { Express } from "express";
import { z } from "zod";
import { user } from "./auth.ts";
import { confirmPassword } from "./confirm-password.ts";
import { pool, rows, one, ensure } from "./db.ts";

export function accountSessionRoutes(app: Express) {
  app.get("/api/v1/me/sessions", async (req, res) => {
    const u = user(req);
    ensure(req.authSessionId, 401, "Please sign in again.");
    const sessions = await rows(
      pool,
      "select * from private.owner_auth_sessions($1,$2)",
      [u.id, req.authSessionId],
    );
    res.json({
      sessions: sessions.slice(0, 100),
      has_more: sessions.length > 100,
    });
  });
  app.post("/api/v1/me/sessions/:id/revoke", async (req, res) => {
    const u = user(req),
      target = z.uuid().parse(req.params.id);
    const { password } = z
      .object({ password: z.string().min(1).max(200) })
      .strict()
      .parse(req.body);
    ensure(req.authSessionId, 401, "Please sign in again.");
    ensure(
      target !== req.authSessionId,
      400,
      "Use Sign out for this current session.",
    );
    await confirmPassword(u, password);
    let result;
    try {
      result = await one(
        pool,
        "select private.revoke_owner_session($1,$2,$3) as revoked",
        [u.id, req.authSessionId, target],
      );
    } catch (error: any) {
      if (error.code === "42501")
        ensure(
          false,
          403,
          "Your account or session changed. Sign in again before continuing.",
        );
      throw error;
    }
    res.json({
      revoked: result?.revoked === true,
      message: result?.revoked
        ? "That sign-in has been ended. Your current sign-in stays active."
        : "That sign-in is no longer available. Refresh the list.",
    });
  });
}
