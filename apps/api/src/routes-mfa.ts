import type { Express, Request } from "express";
import { createClient } from "@supabase/supabase-js";
import { z } from "zod";
import { signedInUser, setSession, activeSession } from "./auth.ts";
import { pool, rows, one, ensure } from "./db.ts";

function mfaUser(req: Request) {
  const u = signedInUser(req);
  ensure(
    u.admin_role || u.staff_role,
    403,
    "Authenticator setup is available for administrator and staff accounts.",
  );
  return u;
}
function client(req: Request) {
  // identify has already validated this request's bearer token or cookie.
  const token =
    req.headers.authorization?.replace(/^Bearer /, "") ||
    req.cookies?.ps_access;
  return createClient(
    process.env.SUPABASE_URL!,
    process.env.SUPABASE_ANON_KEY!,
    {
      global: { headers: { Authorization: `Bearer ${token}` } },
      auth: { persistSession: false, autoRefreshToken: false },
    },
  );
}
export function mfaRoutes(app: Express) {
  app.get("/api/auth/mfa", async (req, res) => {
    const u = mfaUser(req);
    const factors = await rows(
      pool,
      "select id,friendly_name,factor_type,status from private.account_mfa_factors($1) order by created_at",
      [u.id],
    );
    res.json({ verified: u.mfa_verified, factors });
  });
  app.post("/api/auth/mfa/enroll", async (req, res) => {
    const u = mfaUser(req);
    const verified = await one(
      pool,
      "select 1 from private.account_mfa_factors($1) where status='verified'",
      [u.id],
    );
    ensure(
      !verified || u.mfa_verified,
      403,
      "Verify your existing authenticator before adding another.",
    );
    const name = z.string().trim().min(2).max(60).parse(req.body.name);
    const { data, error } = await client(req).auth.mfa.enroll({
      factorType: "totp",
      friendlyName: name,
      issuer: "Pitchside Physio",
    });
    ensure(
      !error && data,
      400,
      "Authenticator setup could not start. Remove an unfinished setup or choose another name.",
    );
    // Secret is returned only at enrollment; never persisted in application
    // tables, audit records, notifications or logs. Auth manages its storage.
    res.status(201).json({
      id: data.id,
      secret: data.totp.secret,
      qr_code: data.totp.qr_code,
    });
  });
  app.post("/api/auth/mfa/verify", async (req, res) => {
    const u = mfaUser(req);
    const v = z
      .object({
        factor_id: z.uuid(),
        code: z.string().regex(/^\d{6}$/),
        native: z.boolean().optional(),
      })
      .parse(req.body);
    ensure(
      await one(
        pool,
        "select 1 from private.account_mfa_factors($2) where id=$1",
        [v.factor_id, u.id],
      ),
      404,
      "Authenticator not found.",
    );
    const { data, error } = await client(req).auth.mfa.challengeAndVerify({
      factorId: v.factor_id,
      code: v.code,
    });
    ensure(
      !error && data,
      400,
      "Authenticator code is invalid or expired. Use a fresh code from your app.",
    );
    const claims = await activeSession(data.access_token, u.id);
    ensure(
      claims?.mfa_verified,
      401,
      "Authenticator session could not be verified. Sign in again.",
    );
    setSession(res, data);
    res.json({
      ok: true,
      ...(v.native
        ? {
            session: {
              access_token: data.access_token,
              refresh_token: data.refresh_token,
            },
          }
        : {}),
    });
  });
  app.post("/api/auth/mfa/factors/:id/cancel", async (req, res) => {
    const u = mfaUser(req),
      id = z.uuid().parse(req.params.id);
    const factor = await one(
      pool,
      "select status from private.account_mfa_factors($2) where id=$1",
      [id, u.id],
    );
    ensure(
      factor && factor.status === "unverified",
      409,
      "Only unfinished authenticator setup can be cancelled here.",
    );
    const { error } = await client(req).auth.mfa.unenroll({ factorId: id });
    ensure(!error, 400, "Authenticator setup could not be cancelled.");
    res.json({ ok: true });
  });
}
