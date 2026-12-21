import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SessionController,
  SessionChangedError,
  parseSession,
  type SessionStorage,
} from "../apps/mobile/src/session-controller.ts";
import { createSessionClient } from "../apps/mobile/src/session-request.ts";

const a = {
  access_token: "synthetic-access-A",
  refresh_token: "synthetic-refresh-A",
};
const b = {
  access_token: "synthetic-access-B",
  refresh_token: "synthetic-refresh-B",
};
const rotated = {
  access_token: "synthetic-access-rotated",
  refresh_token: "synthetic-refresh-rotated",
};
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function storage(initial: string | null = null) {
  let value = initial;
  const adapter: SessionStorage = {
    read: vi.fn(async () => value),
    write: vi.fn(async (next) => {
      value = next;
    }),
    remove: vi.fn(async () => {
      value = null;
    }),
  };
  return { adapter, value: () => value };
}
const response = (status: number, value: unknown) =>
  new Response(JSON.stringify(value), { status });
const start = async (initial = a) => {
  const disk = storage(JSON.stringify(initial));
  const controller = new SessionController(disk.adapter);
  await controller.restore();
  return { disk, controller };
};
afterEach(() => vi.useRealTimers());

describe("Native session persistence and request ownership", () => {
  it.each(["application/octet-stream", "text/csv; charset=utf-8"])(
    "refreshes expired sessions before returning private %s bytes",
    async (mime) => {
      const { controller } = await start();
      const transport: typeof fetch = vi.fn(async (url, options) => {
        expect(options?.credentials).toBe("omit");
        if (String(url).endsWith("/auth/refresh"))
          return response(200, { session: rotated });
        if (
          (options!.headers as Record<string, string>).Authorization ===
          `Bearer ${a.access_token}`
        )
          return response(401, { error: "Expired" });
        return new Response(new Uint8Array([37, 80, 68, 70]), {
          headers: { "content-type": mime },
        });
      });
      const client = createSessionClient(controller, "http://local", transport);
      const bytes = await client.request(
        mime.startsWith("text/csv")
          ? "/v1/admin/finance/export"
          : "/v1/cases/synthetic/files/synthetic/download",
      );
      expect(Array.from(new Uint8Array(bytes))).toEqual([37, 80, 68, 70]);
      expect(transport).toHaveBeenCalledTimes(3);
    },
  );
  it.each(["application/octet-stream", "text/csv; charset=utf-8"])(
    "discards a private %s response when the account changes during download",
    async (mime) => {
      const { controller } = await start();
      const flight = deferred<Response>();
      const client = createSessionClient(
        controller,
        "http://local",
        vi.fn(() => flight.promise),
      );
      const pending = client.request(
        mime.startsWith("text/csv")
          ? "/v1/admin/finance/export"
          : "/v1/cases/synthetic/files/synthetic/download",
      );
      const denied =
        expect(pending).rejects.toBeInstanceOf(SessionChangedError);
      await controller.persist(b);
      flight.resolve(
        new Response(new Uint8Array([37, 80, 68, 70]), {
          headers: { "content-type": mime },
        }),
      );
      await denied;
    },
  );
  it("keeps private file permission failures as JSON errors", async () => {
    const { controller } = await start();
    const client = createSessionClient(
      controller,
      "http://local",
      vi.fn(async () => response(404, { error: "Supporting file not found." })),
    );
    await expect(
      client.request("/v1/cases/synthetic/files/synthetic/download"),
    ).rejects.toMatchObject({
      status: 404,
      message: "Supporting file not found.",
    });
    expect(controller.getSnapshot().session).toEqual(a);
  });
  it("opts out of native cookie jars for authenticated, refresh, logout and anonymous requests", async () => {
    const { controller } = await start();
    const transport: typeof fetch = vi.fn(async (url, options) => {
      expect(options?.credentials).toBe("omit");
      if (String(url).endsWith("/auth/refresh"))
        return response(200, { session: rotated });
      if (String(url).endsWith("/auth/logout"))
        return response(200, { ok: true });
      if (
        (options!.headers as Record<string, string>).Authorization ===
        `Bearer ${a.access_token}`
      )
        return response(401, {});
      return response(200, {});
    });
    const client = createSessionClient(controller, "http://local", transport);
    await client.request("/v1/me");
    await client.signOut();
    await client.request("/v1/jobs");
    expect(transport).toHaveBeenCalledTimes(5);
  });
  it("includes a stalled response body in the request deadline", async () => {
    vi.useFakeTimers();
    const { controller } = await start();
    const transport: typeof fetch = vi.fn(
      async (_url, options) =>
        new Response(
          new ReadableStream({
            start(stream) {
              stream.enqueue(new TextEncoder().encode('{"pending":'));
              options!.signal!.addEventListener("abort", () =>
                stream.error(new Error("aborted body")),
              );
            },
          }),
        ),
    );
    const pending = createSessionClient(
      controller,
      "http://local",
      transport,
      2000,
    )
      .request("/v1/me")
      .catch((e) => e);
    await vi.advanceTimersByTimeAsync(2001);
    expect((await pending).message).toContain("timed out");
    expect(controller.getSnapshot().session).toEqual(a);
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it("clears continued unauthorized or account-denied access but preserves a session after an action-level denial", async () => {
    for (const [path, status, cleared] of [
      ["/v1/me", 401, true],
      ["/v1/me", 403, true],
      ["/v1/admin", 403, false],
    ] as const) {
      const { controller } = await start();
      const transport = vi.fn(async (url) =>
        String(url).endsWith("/auth/refresh")
          ? response(200, { session: rotated })
          : response(status, { error: "Access denied" }),
      );
      await expect(
        createSessionClient(controller, "http://local", transport).request(
          path,
        ),
      ).rejects.toThrow("Access denied");
      expect(controller.getSnapshot().session === null).toBe(cleared);
    }
  });
  it("projects credentials only, rejects malformed records and restores the old two-token format", async () => {
    expect(parseSession({ ...a, user: { private: "ignored" } })).toEqual(a);
    for (const bad of [
      null,
      [],
      {},
      { ...a, access_token: " " },
      { ...a, refresh_token: 8 },
      { ...a, access_token: "x".repeat(32769) },
    ])
      expect(() => parseSession(bad)).toThrow();
    const { controller } = await start();
    expect(controller.getSnapshot()).toMatchObject({
      session: a,
      restored: true,
      storageIssue: null,
    });
  });

  it("removes corrupt saved data, and blocks access if its removal fails", async () => {
    const disk = storage("{invalid");
    const controller = new SessionController(disk.adapter);
    vi.mocked(disk.adapter.remove).mockRejectedValueOnce(
      new Error("platform secret detail"),
    );
    await expect(controller.restore()).resolves.toBeUndefined();
    expect(controller.getSnapshot()).toMatchObject({
      session: null,
      restored: true,
      storageIssue: "clear",
    });
    const transport = vi.fn();
    await expect(
      createSessionClient(controller, "http://local", transport).request(
        "/v1/me",
      ),
    ).rejects.toThrow("Secure storage");
    expect(transport).not.toHaveBeenCalled();
    await controller.retryStorage();
    expect(disk.value()).toBeNull();
    expect(controller.getSnapshot().storageIssue).toBeNull();
  });

  it("handles unreadable secure storage without unhandled rejection or deleting recoverable data", async () => {
    const disk = storage(JSON.stringify(a));
    vi.mocked(disk.adapter.read).mockRejectedValueOnce(
      new Error("keychain unavailable"),
    );
    const controller = new SessionController(disk.adapter);
    await controller.restore();
    expect(controller.getSnapshot()).toMatchObject({
      session: null,
      storageIssue: "restore",
    });
    expect(disk.adapter.remove).not.toHaveBeenCalled();
    await controller.retryStorage();
    expect(controller.getSnapshot()).toMatchObject({
      session: a,
      storageIssue: null,
    });
  });

  it("does not resurrect a delayed startup session after sign-out", async () => {
    const read = deferred<string | null>();
    const disk = storage(JSON.stringify(a));
    vi.mocked(disk.adapter.read).mockReturnValue(read.promise);
    const controller = new SessionController(disk.adapter);
    const restored = controller.restore();
    await Promise.resolve();
    const cleared = controller.persist(null);
    read.resolve(JSON.stringify(a));
    await Promise.all([restored, cleared]);
    expect(controller.getSnapshot().session).toBeNull();
    expect(disk.value()).toBeNull();
  });

  it("serializes a slow credential write before logout and discards its late result", async () => {
    const { disk, controller } = await start();
    const write = deferred<void>();
    const original = disk.adapter.write;
    disk.adapter.write = async (value) => {
      await write.promise;
      await original(value);
    };
    const pending = controller.persist(b).catch((e) => e);
    await Promise.resolve();
    const cleared = controller.persist(null);
    expect(controller.getSnapshot().session).toBeNull();
    write.resolve();
    expect(await pending).toBeInstanceOf(SessionChangedError);
    await cleared;
    expect(disk.value()).toBeNull();
  });

  it("locks the UI after a failed credential save until cleanup succeeds", async () => {
    const { disk, controller } = await start();
    vi.mocked(disk.adapter.write).mockRejectedValueOnce(
      new Error("sensitive platform error"),
    );
    await expect(controller.persist(b)).rejects.toThrow(
      "Secure storage is unavailable",
    );
    expect(controller.getSnapshot()).toMatchObject({
      session: null,
      storageIssue: "clear",
    });
    await controller.retryStorage();
    expect(controller.getSnapshot().storageIssue).toBeNull();
    expect(disk.value()).toBeNull();
  });

  it("coalesces concurrent expired requests and reuses rotated credentials for a late 401", async () => {
    const { controller } = await start();
    const rotation = deferred<Response>(),
      late = deferred<Response>();
    const calls: string[] = [];
    const transport: typeof fetch = vi.fn(async (url, options) => {
      const path = String(url).replace("http://local", "");
      calls.push(path);
      if (path === "/auth/refresh") return rotation.promise;
      const token = (options!.headers as Record<string, string>).Authorization;
      if (token === `Bearer ${rotated.access_token}`)
        return response(200, { path });
      if (path === "/v1/late") return late.promise;
      return response(401, { error: "expired" });
    });
    const client = createSessionClient(controller, "http://local", transport);
    const pending = [
      client.request("/v1/bookings"),
      client.request("/v1/notifications"),
      client.request("/v1/late"),
    ];
    await vi.waitFor(() =>
      expect(calls.filter((p) => p === "/auth/refresh")).toHaveLength(1),
    );
    rotation.resolve(response(200, { session: rotated }));
    await Promise.all(pending.slice(0, 2));
    late.resolve(response(401, { error: "expired" }));
    await pending[2];
    expect(calls.filter((p) => p === "/auth/refresh")).toHaveLength(1);
    expect(controller.getSnapshot()).toMatchObject({
      session: rotated,
      generation: 0,
    });
  });

  it("rejects private responses from a previous account even when the old server request succeeds", async () => {
    const { controller } = await start();
    const old = deferred<Response>();
    const request = createSessionClient(
      controller,
      "http://local",
      vi.fn(() => old.promise),
    ).request;
    const pending = request("/v1/me").catch((e) => e);
    await controller.persist(b);
    old.resolve(
      response(200, { full_name: "Account A", private: "must not render" }),
    );
    expect(await pending).toBeInstanceOf(SessionChangedError);
    expect(controller.getSnapshot().session).toEqual(b);
  });

  it("does not let a late refresh revive the old account after another sign-in", async () => {
    const { disk, controller } = await start();
    const rotation = deferred<Response>();
    const transport = vi.fn(async (url) =>
      String(url).endsWith("/auth/refresh")
        ? rotation.promise
        : response(401, {}),
    );
    const pending = createSessionClient(controller, "http://local", transport)
      .request("/v1/me")
      .catch((e) => e);
    await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(2));
    await controller.persist(b);
    rotation.resolve(response(200, { session: rotated }));
    expect(await pending).toBeInstanceOf(SessionChangedError);
    expect(JSON.parse(disk.value()!)).toEqual(b);
  });

  it("preserves credentials on transient refresh failure but clears a revoked session", async () => {
    for (const status of [429, 503, 401, 403]) {
      const { controller } = await start();
      const transport = vi.fn(async (url) =>
        String(url).endsWith("/auth/refresh")
          ? response(status, { error: "refresh rejected" })
          : response(401, {}),
      );
      await expect(
        createSessionClient(controller, "http://local", transport).request(
          "/v1/me",
        ),
      ).rejects.toThrow();
      expect(controller.getSnapshot().session).toEqual(status < 429 ? null : a);
    }
  });

  it("does not refresh invalid login or replay a failed mutation after a network error", async () => {
    const { controller } = await start();
    const transport = vi.fn(async () =>
      response(401, { error: "Incorrect password" }),
    );
    await expect(
      createSessionClient(controller, "http://local", transport).request(
        "/auth/login",
        "POST",
        {},
      ),
    ).rejects.toThrow("Incorrect password");
    expect(transport).toHaveBeenCalledTimes(1);
    transport.mockRejectedValueOnce(new TypeError("network"));
    await expect(
      createSessionClient(controller, "http://local", transport).request(
        "/v1/jobs",
        "POST",
        {},
      ),
    ).rejects.toThrow("Could not connect");
    expect(transport).toHaveBeenCalledTimes(2);
    expect(controller.getSnapshot().session).toEqual(a);
  });

  it("bounds an unresponsive transport without replaying an ambiguous write", async () => {
    vi.useFakeTimers();
    const { controller } = await start();
    const transport = vi.fn(
      (_url, options) =>
        new Promise<Response>((_resolve, reject) => {
          options!.signal!.addEventListener("abort", () =>
            reject(new Error("aborted")),
          );
        }),
    );
    const pending = createSessionClient(
      controller,
      "http://local",
      transport,
      2000,
    )
      .request("/v1/jobs", "POST", {})
      .catch((e) => e);
    await vi.advanceTimersByTimeAsync(2001);
    expect((await pending).message).toContain("Check its status");
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("signs out locally while offline, reports the remote limit and never restores private state", async () => {
    const { disk, controller } = await start();
    const client = createSessionClient(
      controller,
      "http://local",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    await client.signOut();
    expect(controller.getSnapshot()).toMatchObject({
      session: null,
      storageIssue: null,
    });
    expect(controller.getSnapshot().notice).toContain(
      "Server sign-out could not be confirmed",
    );
    expect(disk.value()).toBeNull();
    const restarted = new SessionController(disk.adapter);
    await restarted.restore();
    expect(restarted.getSnapshot().session).toBeNull();
  });

  it("keeps failed local sign-out storage cleanup visible even when the server accepts logout", async () => {
    const { disk, controller } = await start();
    vi.mocked(disk.adapter.remove).mockRejectedValueOnce(
      new Error("keystore locked"),
    );
    await expect(
      createSessionClient(
        controller,
        "http://local",
        vi.fn(async () => response(200, {})),
      ).signOut(),
    ).rejects.toThrow("Secure storage");
    expect(controller.getSnapshot()).toMatchObject({
      session: null,
      storageIssue: "clear",
    });
    await controller.retryStorage();
    expect(disk.value()).toBeNull();
  });
});
