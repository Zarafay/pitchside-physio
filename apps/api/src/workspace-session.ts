import type { User } from "./auth.ts";
import type { DB } from "./db.ts";

// Both the signed token and the live Auth session must describe the same
// login. A recovery link, OTP or stale pre-upgrade token is not a password.
export function passwordLogin(
  claims: { aal?: string; amr?: { method?: string }[] },
  liveLevel: string,
) {
  return (
    claims.aal === "aal1" &&
    liveLevel === "aal1" &&
    Array.isArray(claims.amr) &&
    claims.amr.some((entry) => entry?.method === "password")
  );
}

export function administratorSession(u: User) {
  return (
    u.is_admin === true &&
    (u.admin_password_verified === true || u.mfa_verified === true)
  );
}

export function departmentSession(
  u: User,
  permission: "finance" | "verification" | "support",
) {
  return (
    administratorSession(u) ||
    (u.mfa_verified === true &&
      u.staff_permissions?.includes(permission) === true)
  );
}

// Recheck at the point of use. Callers separately lock the profile and check
// the current role or department, including after long-running provider work.
export async function liveWorkspaceSession(
  db: DB,
  sessionId: string | undefined,
  userId: string,
) {
  if (!sessionId) return false;
  const result = await db.query(
    "select private.workspace_session($1,$2) as allowed",
    [sessionId, userId],
  );
  return result.rows[0]?.allowed === true;
}
