import { localDemoPassword } from "../scripts/lib/local-demo.ts";
import { beforeAll, afterAll, afterEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { pool } from "../apps/api/src/db.ts";
import {
  authAdmin,
  createAuthClient,
  revokeLocalSession,
  refreshAccountSession,
} from "../apps/api/src/auth.ts";
import {
  AuthApiError,
  AuthRetryableFetchError,
  AuthSessionMissingError,
} from "@supabase/supabase-js";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import {
  SessionController,
  type Session,
} from "../apps/mobile/src/session-controller.ts";
import { createSessionClient } from "../apps/mobile/src/session-request.ts";

const api = "http://127.0.0.1:4100/api",
  password = localDemoPassword();
let id: string, email: string;
const accounts: string[] = [];
beforeAll(async () => {
  await waitForSharedIPBudget({ api: 30, auth: 15, mfa: 0 });
  email = `native-session-${randomUUID()}@example.test`;
  const result = await authAdmin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
  });
  expect(result.error).toBeNull();
  id = result.data.user!.id;
  accounts.push(id);
  await pool.query(
    "insert into public.profiles(id,email,full_name) values($1,$2,'Native session QA')",
    [id, email],
  );
}, 65000);
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await pool.query("delete from public.profiles where id=any($1::uuid[])", [
    accounts,
  ]);
  for (const account of accounts)
    expect((await authAdmin.auth.admin.deleteUser(account)).error).toBeNull();
  await pool.end();
});
async function login(address = email): Promise<Session> {
  const result = await createAuthClient().auth.signInWithPassword({
    email: address,
    password,
  });
  expect(result.error).toBeNull();
  return {
    access_token: result.data.session!.access_token,
    refresh_token: result.data.session!.refresh_token,
  };
}
function controllerFor(session: Session) {
  let saved: string | null = JSON.stringify(session);
  const controller = new SessionController({
    read: async () => saved,
    write: async (value) => {
      saved = value;
    },
    remove: async () => {
      saved = null;
    },
  });
  return { controller, saved: () => saved };
}

it("distinguishes terminal refresh credentials from provider outages and rate limits without leaking details", async () => {
  const client = createAuthClient();
  const refresh = vi.spyOn(client.auth, "refreshSession");
  for (const [error, expected] of [
    [
      new AuthApiError(
        "private provider detail",
        400,
        "refresh_token_not_found",
      ),
      401,
    ],
    [
      new AuthApiError(
        "private provider detail",
        400,
        "refresh_token_already_used",
      ),
      401,
    ],
    [new AuthApiError("private provider detail", 400, "session_expired"), 401],
    [new AuthSessionMissingError(), 401],
    [
      new AuthApiError(
        "private provider detail",
        429,
        "over_request_rate_limit",
      ),
      429,
    ],
    [
      new AuthApiError("private provider detail", 503, "unexpected_failure"),
      503,
    ],
    [new AuthRetryableFetchError("private network detail", 0), 503],
    [
      new AuthApiError("unknown deployment fault", 400, "unexpected_failure"),
      503,
    ],
  ] as const) {
    refresh.mockResolvedValueOnce({
      data: { user: null, session: null },
      error,
    });
    const result = await refreshAccountSession(
      "synthetic-refresh",
      client,
    ).catch((e) => e);
    expect(result.status).toBe(expected);
    expect(result.message).not.toMatch(/private|deployment/);
  }
  refresh.mockRejectedValueOnce(new Error("private transport detail"));
  await expect(
    refreshAccountSession("synthetic-refresh", client),
  ).rejects.toMatchObject({ status: 503 });
  refresh.mockResolvedValueOnce({
    data: { user: null, session: null },
    error: null,
  });
  await expect(
    refreshAccountSession("synthetic-refresh", client),
  ).rejects.toMatchObject({ status: 503 });
});

it("preserves native saved credentials when the real refresh helper classifies a provider outage", async () => {
  const provider = createAuthClient();
  vi.spyOn(provider.auth, "refreshSession").mockResolvedValue({
    data: { user: null, session: null },
    error: new AuthRetryableFetchError("private upstream detail", 503),
  });
  const session = {
    access_token: "synthetic-access",
    refresh_token: "synthetic-refresh",
  };
  const state = controllerFor(session);
  await state.controller.restore();
  const transport: typeof fetch = async (url) => {
    if (!String(url).endsWith("/auth/refresh"))
      return new Response(JSON.stringify({ error: "Access expired" }), {
        status: 401,
      });
    try {
      await refreshAccountSession(session.refresh_token, provider);
    } catch (error: any) {
      return new Response(JSON.stringify({ error: error.message }), {
        status: error.status,
      });
    }
    throw new Error("The injected outage should not succeed");
  };
  await expect(
    createSessionClient(state.controller, api, transport).request("/v1/me"),
  ).rejects.toThrow("unavailable");
  expect(state.controller.getSnapshot().session).toEqual(session);
  expect(JSON.parse(state.saved()!)).toEqual(session);
});

it("keeps native refresh and bearer logout bound to their explicit account despite conflicting cookies", async () => {
  const otherEmail = `native-cookie-${randomUUID()}@example.test`;
  const other = await authAdmin.auth.admin.createUser({
    email: otherEmail,
    password,
    email_confirm: true,
  });
  expect(other.error).toBeNull();
  const otherId = other.data.user!.id;
  accounts.push(otherId);
  await pool.query(
    "insert into public.profiles(id,email,full_name) values($1,$2,'Native cookie QA')",
    [otherId, otherEmail],
  );
  const explicit = await login(),
    cookie = await login(otherEmail);
  const refreshed = await fetch(api + "/auth/refresh", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: `ps_refresh=${cookie.refresh_token}`,
    },
    body: JSON.stringify({
      native: true,
      refresh_token: explicit.refresh_token,
    }),
  });
  expect(refreshed.status).toBe(200);
  const result = await refreshed.json();
  const me = await fetch(api + "/v1/me", {
    headers: { Authorization: `Bearer ${result.session.access_token}` },
  });
  expect((await me.json()).id).toBe(id);
  const signedOut = await fetch(api + "/auth/logout", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${result.session.access_token}`,
      Cookie: `ps_access=${cookie.access_token}`,
    },
    body: "{}",
  });
  expect(signedOut.status).toBe(200);
  expect(
    (
      await fetch(api + "/v1/me", {
        headers: { Authorization: `Bearer ${result.session.access_token}` },
      })
    ).status,
  ).toBe(401);
  expect(
    (
      await fetch(api + "/v1/me", {
        headers: { Authorization: `Bearer ${cookie.access_token}` },
      })
    ).status,
  ).toBe(200);
  const missing = await fetch(api + "/auth/refresh", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: `ps_refresh=${cookie.refresh_token}`,
    },
    body: JSON.stringify({ native: true }),
  });
  expect(missing.status).toBe(401);
});

it("refreshes simultaneous rejected access through real local Auth once and logs out only that session", async () => {
  const original = await login(),
    independent = await login();
  // An invalid access credential is rejected by real Auth; the real refresh
  // credential still identifies the original session. No JWT bypass or mock API.
  const state = controllerFor({
    ...original,
    access_token: "synthetic-rejected-access",
  });
  await state.controller.restore();
  let refreshCalls = 0;
  const transport: typeof fetch = async (url, options) => {
    if (String(url).endsWith("/auth/refresh")) refreshCalls++;
    return fetch(url, options);
  };
  const client = createSessionClient(state.controller, api, transport);
  const responses = await Promise.all([
    client.request("/v1/me"),
    client.request("/v1/bookings"),
    client.request("/v1/notifications"),
    client.request("/v1/jobs?mine=1"),
  ]);
  expect(responses[0].id).toBe(id);
  expect(responses.slice(1)).toEqual([[], [], []]);
  expect(refreshCalls).toBe(1);
  const rotated = state.controller.getSnapshot().session!;
  expect(rotated.access_token).not.toBe("synthetic-rejected-access");
  await client.signOut();
  expect(state.saved()).toBeNull();
  expect(state.controller.getSnapshot().notice).toBe("");
  expect(
    (
      await fetch(api + "/v1/me", {
        headers: { Authorization: `Bearer ${rotated.access_token}` },
      })
    ).status,
  ).toBe(401);
  expect(
    (
      await fetch(api + "/v1/me", {
        headers: { Authorization: `Bearer ${independent.access_token}` },
      })
    ).status,
  ).toBe(200);
  await revokeLocalSession(independent.access_token);
});

it("clears a server-revoked restored session without returning account data", async () => {
  const session = await login();
  const state = controllerFor(session);
  await state.controller.restore();
  await revokeLocalSession(session.access_token);
  await expect(
    createSessionClient(state.controller, api).request("/v1/me"),
  ).rejects.toThrow();
  expect(state.controller.getSnapshot().session).toBeNull();
  expect(state.controller.getSnapshot().notice).toContain("session ended");
  expect(state.saved()).toBeNull();
});

it("clears a restored account denied by the live application suspension guard", async () => {
  const session = await login();
  const state = controllerFor(session);
  await state.controller.restore();
  try {
    await pool.query(
      "update public.profiles set verification_status='suspended' where id=$1",
      [id],
    );
    await expect(
      createSessionClient(state.controller, api).request("/v1/me"),
    ).rejects.toThrow("suspended");
    expect(state.controller.getSnapshot().session).toBeNull();
    expect(state.saved()).toBeNull();
  } finally {
    await pool.query(
      "update public.profiles set verification_status='pending' where id=$1",
      [id],
    );
    await revokeLocalSession(session.access_token);
  }
});

it("does not acknowledge returned or thrown provider logout failures and redacts provider detail", async () => {
  const spy = vi.spyOn(authAdmin.auth.admin, "signOut");
  spy.mockResolvedValueOnce({
    data: null,
    error: new Error("sensitive provider detail"),
  } as any);
  await expect(revokeLocalSession("synthetic-token")).rejects.toMatchObject({
    status: 503,
    message: "Server sign-out could not be confirmed. Please try again.",
  });
  spy.mockRejectedValueOnce(new Error("sensitive transport detail"));
  await expect(revokeLocalSession("synthetic-token")).rejects.toMatchObject({
    status: 503,
    message: "Server sign-out could not be confirmed. Please try again.",
  });
});
