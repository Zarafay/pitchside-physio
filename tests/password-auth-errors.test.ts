import { afterEach, afterAll, expect, it, vi } from "vitest";
import { AuthApiError, AuthRetryableFetchError } from "@supabase/supabase-js";
import {
  passwordSignIn,
  createAuthClient,
  authAdmin,
  type User,
} from "../apps/api/src/auth.ts";
import { confirmPassword } from "../apps/api/src/confirm-password.ts";
import { pool } from "../apps/api/src/db.ts";
const credentials = {
  email: "synthetic-errors@example.test",
  password: "SyntheticPassword!2026",
};
const user = {
  id: "00000000-0000-4000-8000-000000000001",
  email: credentials.email,
  auth_email: credentials.email,
  auth_email_verified: true,
} as unknown as User;
afterEach(() => vi.restoreAllMocks());
afterAll(() => pool.end());
it.each([
  [
    "wrong credentials",
    new AuthApiError("PRIVATE provider detail", 400, "invalid_credentials"),
    401,
    403,
  ],
  [
    "unverified email",
    new AuthApiError("PRIVATE provider detail", 400, "email_not_confirmed"),
    401,
    403,
  ],
  [
    "missing account",
    new AuthApiError("PRIVATE provider detail", 400, "user_not_found"),
    401,
    403,
  ],
  [
    "banned account",
    new AuthApiError("PRIVATE provider detail", 400, "user_banned"),
    401,
    403,
  ],
  [
    "provider throttle",
    new AuthApiError("PRIVATE provider detail", 429, "over_request_rate_limit"),
    429,
    429,
  ],
  [
    "provider outage",
    new AuthApiError("PRIVATE provider detail", 503, "unexpected_failure"),
    503,
    503,
  ],
  [
    "hook failure",
    new AuthApiError("PRIVATE provider detail", 500, "unexpected_failure"),
    503,
    503,
  ],
  [
    "retryable network error",
    new AuthRetryableFetchError("PRIVATE network detail", 0),
    503,
    503,
  ],
  [
    "unknown deployment error",
    new AuthApiError("PRIVATE provider detail", 400, "unexpected_failure"),
    503,
    503,
  ],
  [
    "false credential code on outage",
    new AuthApiError("PRIVATE provider detail", 500, "invalid_credentials"),
    503,
    503,
  ],
] as const)(
  "classifies %s without exposing provider detail",
  async (_name, error, loginStatus, confirmationStatus) => {
    const client = createAuthClient();
    vi.spyOn(client.auth, "signInWithPassword").mockResolvedValue({
      data: { user: null, session: null },
      error,
    });
    const revoke = vi.spyOn(authAdmin.auth.admin, "signOut");
    const loginError = await passwordSignIn(credentials, client).catch(
      (e) => e,
    );
    expect(loginError.status).toBe(loginStatus);
    expect(loginError.message).not.toContain("PRIVATE");
    const confirmationError = await confirmPassword(
      user,
      credentials.password,
      client,
    ).catch((e) => e);
    expect(confirmationError.status).toBe(confirmationStatus);
    expect(confirmationError.message).not.toContain("PRIVATE");
    expect(revoke).not.toHaveBeenCalled();
  },
);
it("handles thrown transport failures and incomplete success as unavailable", async () => {
  const client = createAuthClient(),
    signIn = vi.spyOn(client.auth, "signInWithPassword");
  signIn.mockRejectedValueOnce(new TypeError("PRIVATE network endpoint"));
  await expect(passwordSignIn(credentials, client)).rejects.toMatchObject({
    status: 503,
    message: "Sign-in service is unavailable. Please try again.",
  });
  signIn.mockResolvedValueOnce({
    data: { user: null, session: null },
    error: null,
  } as any); // Deliberately malformed provider success, outside the SDK contract.
  await expect(passwordSignIn(credentials, client)).rejects.toMatchObject({
    status: 503,
  });
});
it("rejects identity mismatch only after disposing of the temporary verification session", async () => {
  const client = createAuthClient();
  vi.spyOn(client.auth, "signInWithPassword").mockResolvedValue({
    data: {
      user: { id: "00000000-0000-4000-8000-000000000002" },
      session: {
        access_token: "synthetic-access",
        refresh_token: "synthetic-refresh",
      },
    },
    error: null,
  } as any);
  const revoked = vi
    .spyOn(authAdmin.auth.admin, "signOut")
    .mockResolvedValue({ data: null, error: null });
  await expect(
    confirmPassword(user, credentials.password, client),
  ).rejects.toMatchObject({ status: 403 });
  expect(revoked).toHaveBeenCalledWith("synthetic-access", "local");
});
it("does not acknowledge password confirmation if temporary-session revocation fails", async () => {
  const client = createAuthClient();
  vi.spyOn(client.auth, "signInWithPassword").mockResolvedValue({
    data: {
      user: { id: user.id },
      session: {
        access_token: "synthetic-access",
        refresh_token: "synthetic-refresh",
      },
    },
    error: null,
  } as any);
  vi.spyOn(authAdmin.auth.admin, "signOut").mockResolvedValue({
    data: null,
    error: new AuthApiError(
      "PRIVATE revocation failure",
      503,
      "unexpected_failure",
    ),
  });
  await expect(
    confirmPassword(user, credentials.password, client),
  ).rejects.toMatchObject({
    status: 503,
    message: "Could not finish the security check. Please try again.",
  });
});
it("requires verified matching Auth identity before contacting password service", async () => {
  const client = createAuthClient(),
    signIn = vi.spyOn(client.auth, "signInWithPassword");
  await expect(
    confirmPassword(
      { ...user, auth_email_verified: false },
      credentials.password,
      client,
    ),
  ).rejects.toMatchObject({ status: 403 });
  expect(signIn).not.toHaveBeenCalled();
});
