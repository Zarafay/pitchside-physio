import {
  administratorSession,
  liveWorkspaceSession,
  passwordLogin,
} from "./workspace-session.ts";
import { origins } from "./origins.ts";
import {
  createClient,
  isAuthApiError,
  isAuthRetryableFetchError,
  isAuthSessionMissingError,
} from "@supabase/supabase-js";
import type { Request, Response, NextFunction } from "express";
import { one, pool, AppError } from "./db.ts";
export const createAuthClient = () =>
  createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_ANON_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
export const auth = createAuthClient();
export async function passwordSignIn(
  credentials: { email: string; password: string },
  client = createAuthClient(),
) {
  try {
    const { data, error } = await client.auth.signInWithPassword(credentials);
    if (error) throw error;
    if (
      !data.user ||
      !data.session?.access_token ||
      !data.session.refresh_token
    )
      throw new Error("Incomplete password authentication result");
    return { user: data.user, session: data.session };
  } catch (error) {
    if (isAuthApiError(error) && error.status === 429)
      throw new AppError(
        429,
        "Sign-in service is busy. Please try again shortly.",
      );
    if (
      isAuthApiError(error) &&
      (error.status ?? 0) < 500 &&
      [
        "invalid_credentials",
        "email_not_confirmed",
        "user_not_found",
        "user_banned",
      ].includes(error.code || "")
    )
      throw new AppError(401, "Email or password is incorrect.");
    // Provider/hook/transport failures are not evidence of a wrong password.
    throw new AppError(
      503,
      "Sign-in service is unavailable. Please try again.",
    );
  }
}
// Call only after signature/user validation by Supabase Auth.
export async function activeSession(token: string, userId: string) {
  const claims = JSON.parse(
    Buffer.from(token.split(".")[1], "base64url").toString(),
  );
  if (!claims.session_id) return null;
  const session = await one(
    pool,
    "select * from private.active_auth_session($1,$2)",
    [claims.session_id, userId],
  );
  if (!session) return null;
  claims.password_verified = passwordLogin(claims, session.aal);
  claims.mfa_verified =
    claims.aal === "aal2" &&
    session.aal === "aal2" &&
    session.factor_status === "verified";
  return claims;
}
export const authAdmin = createClient(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
  { auth: { persistSession: false, autoRefreshToken: false } },
);
export async function revokeLocalSession(token: string) {
  try {
    const { error } = await authAdmin.auth.admin.signOut(token, "local");
    if (error) throw error;
  } catch {
    // The SDK reports many provider failures as data, not thrown exceptions.
    // Never acknowledge revocation when the provider did not confirm it.
    throw new AppError(
      503,
      "Server sign-out could not be confirmed. Please try again.",
    );
  }
}
export async function refreshAccountSession(
  token: string,
  client = createAuthClient(),
) {
  try {
    const { data, error } = await client.auth.refreshSession({
      refresh_token: token,
    });
    if (error) throw error;
    if (!data.session?.access_token || !data.session.refresh_token)
      throw new Error("Missing refreshed session");
    return data.session;
  } catch (error) {
    if (isAuthApiError(error) && error.status === 429)
      throw new AppError(
        429,
        "Sign-in service is busy. Please try again shortly.",
      );
    if (
      !isAuthRetryableFetchError(error) &&
      !(isAuthApiError(error) && (error.status ?? 0) >= 500) &&
      (isAuthSessionMissingError(error) ||
        (isAuthApiError(error) &&
          [
            "refresh_token_not_found",
            "refresh_token_already_used",
            "session_expired",
            "session_not_found",
            "user_not_found",
            "user_banned",
          ].includes(error.code || "")))
    )
      throw new AppError(401, "Please sign in again.");
    // Unknown/provider/transport failures are not evidence of invalid tokens.
    throw new AppError(
      503,
      "Sign-in service is unavailable. Please try again.",
    );
  }
}
export type User = {
  id: string;
  full_name: string;
  email: string;
  is_admin: boolean;
  is_practitioner: boolean;
  verification_status: string;
  profession: string;
  county: string;
  [key: string]: any;
};
declare global {
  namespace Express {
    interface Request {
      user?: User;
      authSessionId?: string;
      authExpiresAt?: Date;
    }
  }
}
export function setSession(res: Response, session: any) {
  res.cookie("ps_access", session.access_token, {
    httpOnly: true,
    sameSite: "lax",
    secure: origins().secure,
    maxAge: 3600000,
    path: "/",
  });
  res.cookie("ps_refresh", session.refresh_token, {
    httpOnly: true,
    sameSite: "lax",
    secure: origins().secure,
    maxAge: 7 * 86400000,
    path: "/api/auth",
  });
}
export async function identify(
  req: Request,
  _res: Response,
  next: NextFunction,
) {
  try {
    const token =
      req.headers.authorization?.replace(/^Bearer /, "") ||
      req.cookies?.ps_access;
    if (!token) return next();
    const { data, error } = await auth.auth.getUser(token);
    if (!error && data.user) {
      // Only inspect claims after Auth has validated the token. A signed JWT
      // alone can outlive logout; require its session to still exist as well.
      const claims = await activeSession(token, data.user.id);
      if (!claims) return next();
      // A cookie-backed tab may outlive a login/account change in another tab.
      // Bound conversation requests must never silently adopt that new session.
      const expectedSession = req.headers["x-pitchside-session"];
      if (
        expectedSession !== undefined &&
        expectedSession !== claims.session_id
      )
        throw new AppError(
          412,
          "Your session changed. Refresh your workspace.",
        );
      req.authSessionId = claims.session_id;
      if (Number.isFinite(claims.exp))
        req.authExpiresAt = new Date(claims.exp * 1000);
      req.user = await one<User>(
        pool,
        "select * from public.profiles where id=$1",
        [data.user.id],
      );
      if (req.user) {
        req.user.auth_email = data.user.email?.trim().toLowerCase();
        req.user.auth_email_verified = !!data.user.email_confirmed_at;
        req.user.admin_role = req.user.is_admin;
        const staff = await one(
          pool,
          "select permissions from private.staff_access where user_id=$1",
          [req.user.id],
        );
        req.user.staff_role = !!staff?.permissions?.length;
        req.user.staff_permissions = claims.mfa_verified
          ? (staff?.permissions ?? [])
          : [];
        req.user.mfa_verified = claims.mfa_verified;
        req.user.admin_password_verified =
          req.user.admin_role &&
          claims.password_verified &&
          (await liveWorkspaceSession(pool, claims.session_id, req.user.id));
        // Only a full admin may use a password session. A delegated staff
        // member still has no permissions until their factor is verified.
        req.user.is_admin = administratorSession(req.user);
        req.user.admin_mfa_required =
          (req.user.admin_role || req.user.staff_role) &&
          !req.user.is_admin &&
          !claims.mfa_verified;
      }
    }
    next();
  } catch (e) {
    next(e);
  }
}
export function signedInUser(req: Request) {
  if (!req.user) throw new AppError(401, "Please sign in to continue.");
  if (req.user.verification_status === "suspended")
    throw new AppError(403, "This account is suspended. Contact support.");
  return req.user;
}
export function user(req: Request) {
  const u = signedInUser(req);
  if (u.admin_mfa_required)
    throw new AppError(
      403,
      "Complete authenticator verification to access your workspace.",
    );
  return u;
}
export function admin(req: Request) {
  const u = user(req);
  if (!u.is_admin) throw new AppError(403, "Administrator access required.");
  return u;
}

export function financeStaff(req: Request) {
  const u = user(req);
  if (!u.is_admin && !u.staff_permissions?.includes("finance"))
    throw new AppError(403, "Finance workspace permission required.");
  return { ...u, auth_session_id: req.authSessionId };
}

export function verificationStaff(req: Request) {
  const u = user(req);
  if (!u.is_admin && !u.staff_permissions?.includes("verification"))
    throw new AppError(403, "Verification workspace permission required.");
  return u;
}

export function supportStaff(req: Request) {
  const u = user(req);
  if (!u.is_admin && !u.staff_permissions?.includes("support"))
    throw new AppError(403, "Support workspace permission required.");
  return u;
}
