import type { Express, Request } from "express";
import { z } from "zod";
import { auth, authAdmin, createAuthClient, user } from "./auth.ts";
import { confirmPassword } from "./confirm-password.ts";
import { ensure, one, transaction, AppError, type DB } from "./db.ts";

const token = (req: Request) =>
  req.headers.authorization?.replace(/^Bearer /, "") || req.cookies?.ps_access;

async function identity(req: Request) {
  const u = user(req);
  const { data, error } = await auth.auth.getUser(token(req));
  ensure(!error && data.user?.id === u.id, 401, "Please sign in again.");
  ensure(
    u.auth_email_verified &&
      data.user!.email?.toLowerCase() === u.email.toLowerCase(),
    409,
    "Your email identity changed. Sign in again before continuing.",
  );
  const pending = data.user!.new_email?.toLowerCase();
  return {
    u,
    current_email: u.email,
    pending_email:
      pending && pending !== u.email.toLowerCase() ? pending : null,
  };
}

async function mutateIdentity<T>(
  req: Request,
  run: (state: Awaited<ReturnType<typeof identity>>, db: DB) => Promise<T>,
) {
  const { id } = user(req);
  return transaction(async (db) => {
    // Auth reads pending tokens before its update. Concurrent confirmations can
    // otherwise overwrite each other's progress. This account-scoped lock also
    // covers resends, across API processes. Fail promptly instead of queuing
    // connections behind a provider request. No Auth row lock is held here.
    const lock = await one(
      db,
      "select pg_try_advisory_xact_lock(hashtextextended('email-identity:'||$1,0)) locked",
      [id],
    );
    ensure(
      lock?.locked,
      409,
      "Another email change request is in progress. Wait for it to finish, then try again with the latest code.",
    );
    return run(await identity(req), db);
  });
}

export function emailIdentityRoutes(app: Express) {
  app.get("/api/v1/me/email", async (req, res) => {
    const { current_email, pending_email } = await identity(req);
    res.json({ current_email, pending_email });
  });
  app.post("/api/v1/me/email/request", async (req, res) => {
    const response = await mutateIdentity(req, async ({ u, current_email }) => {
      const v = z
        .object({
          email: z
            .email()
            .max(254)
            .transform((x) => x.toLowerCase()),
          password: z.string().min(1).max(200),
        })
        .strict()
        .parse(req.body);
      ensure(
        v.email !== current_email.toLowerCase(),
        400,
        "Choose a different email address.",
      );
      await confirmPassword(u, v.password);
      // Use the already authenticated caller's token; never use the service-role
      // identity or a new password-only session to initiate an administrator change.
      let result: Response;
      try {
        result = await fetch(`${process.env.SUPABASE_URL}/auth/v1/user`, {
          method: "PUT",
          headers: {
            apikey: process.env.SUPABASE_ANON_KEY!,
            Authorization: `Bearer ${token(req)}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ email: v.email }),
          signal: AbortSignal.timeout(8000),
          redirect: "error",
        });
      } catch {
        throw new AppError(
          503,
          "The email service is unavailable. Check your pending address before trying again.",
        );
      }
      ensure(
        result.ok,
        result.status === 429 ? 429 : result.status >= 500 ? 503 : 400,
        "The email change could not be started. Check the address, wait a minute and try again.",
      );
      // Do not expose Auth's raw response, credentials, provider detail or whether
      // a different user owns a submitted address.
      return {
        ok: true,
        message:
          "Check both email addresses and enter their latest codes, one at a time. Your current address stays active until both are confirmed.",
      };
    });
    res.status(202).json(response);
  });
  app.post("/api/v1/me/email/verify", async (req, res) => {
    const response = await mutateIdentity(
      req,
      async ({ u, current_email, pending_email }, db) => {
        const v = z
          .object({
            code: z.string().regex(/^\d{6}$/),
            mailbox: z.enum(["current", "new"]),
          })
          .strict()
          .parse(req.body);
        ensure(
          pending_email,
          409,
          "There is no pending email change. Refresh your settings.",
        );
        const result = await createAuthClient().auth.verifyOtp({
          email: v.mailbox === "current" ? current_email : pending_email,
          token: v.code,
          type: "email_change",
        });
        ensure(
          !result.error,
          result.error?.status === 429 ? 429 : 400,
          "This code is invalid or expired. Use the latest code from each address.",
        );
        if (result.data.session) {
          const revoked = await authAdmin.auth.admin.signOut(
            result.data.session.access_token,
            "local",
          );
          ensure(
            !revoked.error,
            503,
            "The confirmation session could not be closed. Sign in again to check your email address.",
          );
        }
        ensure(
          !result.data.user || result.data.user.id === u.id,
          409,
          "Email confirmation could not be matched to this account.",
        );
        const profile = await one(
          db,
          "select email,account_state from public.profiles where id=$1",
          [u.id],
        );
        const complete = profile?.email.toLowerCase() === pending_email;
        return {
          ok: true,
          complete,
          sign_in_required: complete,
          message: complete
            ? "Email changed. Sign in again with your new address."
            : "Code confirmed. Enter the latest code sent to the other address.",
        };
      },
    );
    if (response.complete) {
      res.clearCookie("ps_access", { path: "/" });
      res.clearCookie("ps_refresh", { path: "/api/auth" });
    }
    res.json(response);
  });
}
