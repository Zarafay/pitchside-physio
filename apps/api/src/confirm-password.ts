import {
  createAuthClient,
  passwordSignIn,
  authAdmin,
  type User,
} from "./auth.ts";
import { ensure, AppError } from "./db.ts";
// Verify credentials without replacing the caller's session. The short-lived
// verification session is revoked immediately and is never returned or logged.
export async function confirmPassword(
  u: User,
  password: string,
  client = createAuthClient(),
) {
  ensure(
    u.auth_email_verified && u.auth_email === u.email.toLowerCase(),
    403,
    "Verify your current email before continuing.",
  );
  let result;
  try {
    result = await passwordSignIn({ email: u.auth_email, password }, client);
  } catch (error) {
    if (error instanceof AppError && error.status === 401)
      throw new AppError(403, "Password confirmation failed.");
    throw error;
  }
  if (result.session) {
    const revoked = await authAdmin.auth.admin.signOut(
      result.session.access_token,
      "local",
    );
    ensure(
      !revoked.error,
      503,
      "Could not finish the security check. Please try again.",
    );
  }
  ensure(result.user.id === u.id, 403, "Password confirmation failed.");
}
