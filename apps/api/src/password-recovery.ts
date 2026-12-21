import type { SupabaseClient, Session } from "@supabase/supabase-js";
import { activeSession } from "./auth.ts";
import { ensure } from "./db.ts";

// Both the browser link and mobile code use this completion policy. Recovery
// sessions never become an application login and successful reset signs out all
// devices. MFA factors are preserved; password recovery cannot remove them.
export async function completePasswordRecovery(
  isolated: SupabaseClient,
  session: Session,
  userId: string,
  password: string,
) {
  const claims = await activeSession(session.access_token, userId);
  ensure(
    claims?.amr?.some(
      (method: { method: string; timestamp: number }) =>
        ["recovery", "otp"].includes(method.method) &&
        method.timestamp >= Date.now() / 1000 - 1800,
    ),
    401,
    "Open a fresh password recovery email to change your password.",
  );
  const updated = await isolated.auth.updateUser({ password });
  ensure(
    !updated.error,
    400,
    "Password could not be updated. Request a fresh code and use a new password with at least 12 characters.",
  );
  // The Auth password update commits its outbox event, audit record and
  // revocation in the same database transaction (migration 012). Do not emit
  // again here or depend on a second HTTP call after the password has changed.
}
