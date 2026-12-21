import { webLink } from "./origins.ts";
import { securityActivityRoutes } from "./security-activity.ts";
import { saveProfile } from "./profile-editor.ts";
import { studentProfileRoutes } from "./student-profiles.ts";
import { travelPreferenceRoutes } from "./travel-preferences.ts";
import { accountSessionRoutes } from "./account-sessions.ts";
import { auditStaffRead } from "./staff-read-audit.ts";
import { notificationVisibility } from "./operations-alerts.ts";
import { reviewPractitionerBookings } from "./booking-eligibility.ts";
import { credentialEligibilityView } from "./credential-eligibility.ts";
import {
  deviceInput,
  registerDevice,
  listDevices,
  disableDevice,
} from "./push-devices.ts";
import { informationProjection } from "./credential-information.ts";
import { hashDocument, cleanDocumentBytes } from "./document-quarantine.ts";
import { organisationContexts } from "./organisation-context.ts";
import type { Express } from "express";
import { randomUUID } from "node:crypto";
import { completePasswordRecovery } from "./password-recovery.ts";
import { z } from "zod";
import {
  authAdmin,
  activeSession,
  createAuthClient,
  passwordSignIn,
  setSession,
  signedInUser,
  revokeLocalSession,
  refreshAccountSession,
  user,
} from "./auth.ts";
import { pool, rows, one, transaction, ensure } from "./db.ts";
import { emit, admins, audit } from "./events.ts";
import { uuid } from "./domain.ts";
export function accountRoutes(app: Express) {
  travelPreferenceRoutes(app);
  studentProfileRoutes(app);
  accountSessionRoutes(app);
  securityActivityRoutes(app);
  app.get("/api/v1/availability", async (req, res) => {
    res.json(
      await rows(
        pool,
        "select * from public.availability_blocks where user_id=$1 order by starts_at",
        [user(req).id],
      ),
    );
  });
  app.post("/api/v1/availability", async (req, res) => {
    const u = user(req),
      v = z
        .object({
          starts_at: z.iso.datetime(),
          ends_at: z.iso.datetime(),
          label: z.string().min(1).max(120),
        })
        .refine(
          (v) => new Date(v.ends_at) > new Date(v.starts_at),
          "End must be after start",
        )
        .parse(req.body);
    ensure(u.is_practitioner, 403, "Practitioner profile required.");
    await transaction(async (db) => {
      await db.query("select id from public.profiles where id=$1 for update", [
        u.id,
      ]);
      ensure(
        !(await one(
          db,
          "select 1 from public.bookings where practitioner_id=$1 and status in ('confirmed','awaiting_payment','awaiting_completion','disputed') and tstzrange(starts_at,ends_at,'[)') && tstzrange($2::timestamptz,$3::timestamptz,'[)')",
          [u.id, v.starts_at, v.ends_at],
        )),
        409,
        "This time overlaps a booking. Resolve that booking before marking unavailable.",
      );
      await db.query(
        "insert into public.availability_blocks(user_id,starts_at,ends_at,label) values($1,$2,$3,$4)",
        [u.id, v.starts_at, v.ends_at, v.label],
      );
    });
    res.status(201).json({ ok: true });
  });
  app.post("/api/v1/availability/:id/remove", async (req, res) => {
    const u = user(req),
      id = uuid.parse(req.params.id);
    await transaction(async (db) => {
      await db.query("select id from public.profiles where id=$1 for update", [
        u.id,
      ]);
      const removed = await one(
        db,
        "delete from public.availability_blocks where id=$1 and user_id=$2 returning id",
        [id, u.id],
      );
      if (removed) await reviewPractitionerBookings(db, u.id, u.id);
    });
    res.json({ ok: true });
  });
  app.get("/api/v1/devices", async (req, res) => {
    const u = user(req);
    res.json({
      devices: await listDevices(pool, u.id, req.authSessionId!),
      delivery_configured: false,
    });
  });
  app.post("/api/v1/devices", async (req, res) => {
    const u = user(req);
    res.json(
      await registerDevice(
        u.id,
        req.authSessionId!,
        deviceInput.parse(req.body),
      ),
    );
  });
  app.post("/api/v1/devices/:id/disable", async (req, res) => {
    const u = user(req);
    const v = z
      .object({ revision: z.number().int().positive() })
      .strict()
      .parse(req.body);
    res.json(await disableDevice(u.id, uuid.parse(req.params.id), v.revision));
  });
  app.post("/api/auth/recover", async (req, res) => {
    const v = z
      .object({
        access_token: z.string().min(20),
        refresh_token: z.string().min(10),
        password: z.string().min(12).max(200),
      })
      .parse(req.body);
    const isolated = createAuthClient();
    const checked = await isolated.auth.setSession({
      access_token: v.access_token,
      refresh_token: v.refresh_token,
    });
    ensure(
      !checked.error && checked.data.user,
      401,
      "This recovery link is invalid or expired. Request another email.",
    );
    await completePasswordRecovery(
      isolated,
      checked.data.session!,
      checked.data.user.id,
      v.password,
    );
    res.clearCookie("ps_access", { path: "/" });
    res.clearCookie("ps_refresh", { path: "/api/auth" });
    res.json({ ok: true });
  });
  app.post("/api/auth/recover-code", async (req, res) => {
    const v = z
      .object({
        email: z.email(),
        code: z.string().regex(/^\d{6}$/),
        password: z.string().min(12).max(200),
      })
      .parse(req.body);
    // Validate the new password before consuming the single-use code. A
    // recovery OTP is accepted only for its email and purpose, never signup.
    const isolated = createAuthClient();
    const { data, error } = await isolated.auth.verifyOtp({
      email: v.email.toLowerCase(),
      token: v.code,
      type: "recovery",
    });
    ensure(
      !error && data.session && data.user,
      401,
      "This recovery code is invalid or expired. Request a new code.",
    );
    await completePasswordRecovery(
      isolated,
      data.session,
      data.user.id,
      v.password,
    );
    res.clearCookie("ps_access", { path: "/" });
    res.clearCookie("ps_refresh", { path: "/api/auth" });
    res.json({ ok: true });
  });
  app.post("/api/auth/login", async (req, res) => {
    const v = z
      .object({
        email: z.email(),
        password: z.string().min(1).max(200),
        native: z.boolean().optional(),
      })
      .parse(req.body);
    const data = await passwordSignIn({ email: v.email, password: v.password });
    setSession(res, data.session);
    res.json({
      ok: true,
      ...(v.native
        ? {
            session: {
              access_token: data.session.access_token,
              refresh_token: data.session.refresh_token,
            },
          }
        : {}),
    });
  });
  app.post("/api/auth/refresh", async (req, res) => {
    const native = req.body?.native === true;
    const token = native
      ? req.body.refresh_token
      : req.cookies?.ps_refresh || req.body?.refresh_token;
    ensure(
      typeof token === "string" && token.length > 0 && token.length <= 32768,
      401,
      "Please sign in again.",
    );
    const session = await refreshAccountSession(token);
    setSession(res, session);
    res.json({
      ok: true,
      ...(native
        ? {
            session: {
              access_token: session.access_token,
              refresh_token: session.refresh_token,
            },
          }
        : {}),
    });
  });
  app.post("/api/auth/logout", async (req, res) => {
    const token =
      req.headers.authorization?.replace(/^Bearer /, "") ||
      req.cookies?.ps_access;
    if (token) await revokeLocalSession(token);
    res.clearCookie("ps_access", { path: "/" });
    res.clearCookie("ps_refresh", { path: "/api/auth" });
    res.json({ ok: true });
  });
  app.post("/api/auth/register", async (req, res) => {
    const v = z
      .object({
        email: z.email(),
        password: z.string().min(12).max(200),
        full_name: z.string().min(2).max(100),
        profession: z.enum([
          "Club organiser",
          "Physiotherapist",
          "Athletic therapist",
          "Physical therapist",
          "Sports therapist",
          "Other practitioner",
          "Student",
        ]),
        county: z.string().min(2).max(60),
      })
      .parse(req.body);
    const { error } = await createAuthClient().auth.signUp({
      email: v.email.toLowerCase(),
      password: v.password,
      options: {
        data: {
          pitchside_onboarding: "v1",
          full_name: v.full_name,
          profession: v.profession,
          county: v.county,
        },
        emailRedirectTo: webLink("/verify-email"),
      },
    });
    ensure(
      !error || error.code === "user_already_exists",
      error?.status === 429 ? 429 : 400,
      "Registration could not be completed. Please wait a moment and try again.",
    );
    res.status(202).json({
      ok: true,
      verification_required: true,
      message:
        "If this address can be registered, a verification code has been sent. Existing members can sign in or reset their password.",
    });
  });
  app.post("/api/auth/resend-verification", async (req, res) => {
    const email = z.email().parse(req.body.email).toLowerCase();
    // Same response for absent, already verified and unverified accounts.
    await createAuthClient().auth.resend({
      type: "signup",
      email,
      options: { emailRedirectTo: webLink("/verify-email") },
    });
    res.json({
      ok: true,
      message:
        "If verification is pending, a fresh code will arrive. Please wait a minute before requesting another.",
    });
  });
  app.post("/api/auth/verify-email", async (req, res) => {
    const v = z
      .object({
        email: z.email(),
        code: z.string().regex(/^\d{6}$/),
        native: z.boolean().optional(),
      })
      .parse(req.body);
    const { data, error } = await createAuthClient().auth.verifyOtp({
      email: v.email.toLowerCase(),
      token: v.code,
      type: "signup",
    });
    ensure(
      !error && data.session && data.user?.email_confirmed_at,
      400,
      "This code is invalid or expired. Use the latest email or request a new code.",
    );
    ensure(
      await one(pool, "select 1 from public.profiles where id=$1", [
        data.user.id,
      ]),
      403,
      "Account profile is unavailable. Contact support.",
    );
    setSession(res, data.session);
    res.json({
      ok: true,
      ...(v.native
        ? {
            session: {
              access_token: data.session.access_token,
              refresh_token: data.session.refresh_token,
            },
          }
        : {}),
    });
  });
  app.post("/api/auth/password-reset", async (req, res) => {
    const email = z.email().parse(req.body.email).toLowerCase();
    await createAuthClient().auth.resetPasswordForEmail(email, {
      redirectTo: webLink("/reset-password"),
    });
    res.json({
      ok: true,
      message: "If an account exists, a recovery email will arrive shortly.",
    });
  });
  app.get("/api/v1/me", async (req, res) => {
    const u = signedInUser(req);
    if (u.admin_mfa_required) {
      return res.json({
        id: u.id,
        session_id: req.authSessionId,
        full_name: u.full_name,
        is_admin: !!u.admin_role,
        staff_role: !!u.staff_role,
        staff_permissions: [],
        admin_mfa_required: true,
        mfa_verified: false,
        is_practitioner: false,
        local: true,
      });
    }
    const organisations = await organisationContexts(pool, u.id);
    res.json({
      ...u,
      session_id: req.authSessionId,
      is_admin: u.admin_role,
      local: true,
      credential_eligibility: await credentialEligibilityView(pool, u),
      organisations,
      organisation: organisations.length === 1 ? organisations[0] : null,
    });
  });
  app.patch("/api/v1/me", async (req, res) => {
    const u = user(req);
    res.json(await transaction((db) => saveProfile(db, u.id, req.body)));
  });
  app.patch("/api/v1/preferences", async (req, res) => {
    const u = user(req),
      v = z
        .object({
          discovery: z.boolean(),
          messages: z.boolean(),
          push: z.boolean(),
        })
        .parse(req.body);
    await transaction(async (db) => {
      await db.query(
        "update public.profiles set notifications=$2 where id=$1",
        [u.id, { ...v, email: true }],
      );
      await emit(db, "preferences.changed", "profile", u.id, u.id, [u.id]);
    });
    res.json({ ok: true });
  });
  app.get("/api/v1/notifications", async (req, res) => {
    res.json(
      await rows(
        pool,
        `select n.* from public.notifications n where n.user_id=$1 and ${notificationVisibility} order by n.created_at desc limit 100`,
        [user(req).id],
      ),
    );
  });
  app.get("/api/v1/notifications/:id", async (req, res) => {
    const u = user(req);
    const n = await one(
      pool,
      `select n.id,n.href from public.notifications n where n.id=$1 and n.user_id=$2 and ${notificationVisibility}`,
      [uuid.parse(req.params.id), u.id],
    );
    ensure(n, 404, "Notification not found.");
    res.json(n);
  });
  app.post("/api/v1/notifications/read", async (req, res) => {
    const u = user(req);
    await pool.query(
      `update public.notifications n set read_at=now() where n.user_id=$1 and n.read_at is null and ${notificationVisibility}`,
      [u.id],
    );
    res.json({ ok: true });
  });
  app.get("/api/v1/credentials", async (req, res) => {
    res.json(
      await rows(
        pool,
        `select ${informationProjection},c.review_version,c.id,c.kind,c.label,c.expires_at,c.status,c.review_note,c.created_at,case when c.storage_path is null then 'not_required' else coalesce(ds.status,'queued') end as scan_status from public.credentials c left join private.document_scans ds on ds.credential_id=c.id where c.user_id=$1 order by c.created_at desc`,
        [user(req).id],
      ),
    );
  });
  app.post("/api/v1/credentials", async (req, res) => {
    const u = user(req),
      v = z
        .object({
          kind: z.enum([
            "qualification",
            "insurance",
            "first_aid",
            "registration",
            "student_enrolment",
          ]),
          label: z.string().min(3).max(120),
          expires_at: z.iso.date().nullable(),
          filename: z.string().max(120),
          content: z.string().min(10).max(14000000),
          mime: z.enum(["application/pdf", "image/png", "image/jpeg"]),
        })
        .parse(req.body);
    ensure(u.is_practitioner, 403, "Practitioner profile required.");
    const buffer = Buffer.from(v.content, "base64");
    ensure(
      buffer.length > 0 && buffer.toString("base64") === v.content,
      400,
      "Use a valid base64-encoded document.",
    );
    ensure(
      buffer.length <= 10 * 1024 * 1024,
      413,
      "Maximum file size is 10 MB.",
    );
    const valid =
      v.mime === "application/pdf"
        ? buffer.subarray(0, 5).toString() === "%PDF-"
        : v.mime === "image/png"
          ? buffer
              .subarray(0, 8)
              .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
          : buffer[0] === 255 && buffer[1] === 216;
    ensure(valid, 400, "The document format does not match its contents.");
    const path = `${u.id}/${randomUUID()}`;
    const credentialId = await transaction(async (db) => {
      await db.query(
        "select pg_advisory_xact_lock_shared(hashtextextended('account-storage:'||$1,0))",
        [u.id],
      );
      const live = await one(
        db,
        "select id from public.profiles where id=$1 and account_state='active' and verification_status<>'suspended' for share",
        [u.id],
      );
      ensure(live, 409, "Account access changed.");
      try {
        const { error } = await authAdmin.storage
          .from("credentials")
          .upload(path, buffer, { contentType: v.mime, upsert: false });
        ensure(
          !error,
          503,
          "Document storage is unavailable. Please try again.",
        );
        const c = await one(
          db,
          "insert into public.credentials(user_id,kind,label,expires_at,storage_path) values($1,$2,$3,$4,$5) returning id",
          [u.id, v.kind, v.label, v.expires_at, path],
        );
        await db.query(
          "insert into private.document_scans(credential_id,storage_path,sha256,size_bytes,mime) values($1,$2,$3,$4,$5)",
          [c.id, path, hashDocument(buffer), buffer.length, v.mime],
        );
        await emit(db, "document.received", "credential", c.id, u.id, [u.id]);
        await audit(db, u.id, "credential.submitted", c.id);
        return c.id;
      } catch (e) {
        await authAdmin.storage.from("credentials").remove([path]);
        throw e;
      }
    });
    res.status(201).json({ ok: true, id: credentialId, scan_status: "queued" });
  });
  app.get("/api/v1/credentials/:id/document", async (req, res) => {
    const u = user(req),
      c = await one(pool, "select * from public.credentials where id=$1", [
        uuid.parse(req.params.id),
      ]);
    ensure(
      c &&
        (c.user_id === u.id ||
          u.is_admin ||
          u.staff_permissions?.includes("verification")),
      404,
      "Document not found.",
    );
    ensure(
      c.storage_path,
      404,
      "This synthetic credential has no uploaded file.",
    );
    const bytes = await cleanDocumentBytes(c);
    if (c.user_id !== u.id)
      await auditStaffRead(
        u,
        req.authSessionId,
        "credential_document",
        c.id,
        "verification",
      );
    await audit(pool, u.id, "credential.document_viewed", c.id);
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="credential-document"',
    );
    res.setHeader("Cache-Control", "no-store");
    res.send(bytes);
  });
  app.get("/api/v1/earnings", async (req, res) => {
    res.json(
      await rows(
        pool,
        "select b.id,b.fee,b.payout_status,b.status,b.starts_at,j.title,o.name organisation_name,(select json_build_object('status',t.status,'amount',t.amount,'amount_reversed',t.amount_reversed,'currency',t.currency) from private.practitioner_transfers t where t.booking_id=b.id and t.status<>'cancelled') transfer from public.bookings b join public.jobs j on j.id=b.job_id left join public.organisations o on o.id=j.organisation_id where b.practitioner_id=$1 and b.payment_status=$2 order by b.starts_at desc",
        [user(req).id, "paid"],
      ),
    );
  });
}
