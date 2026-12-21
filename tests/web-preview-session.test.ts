import { expect, it, vi } from "vitest";
import { webPreviewSessionStorage } from "../apps/mobile/src/web-preview-session.ts";
import { SessionController } from "../apps/mobile/src/session-controller.ts";
import { mobileNotificationRoute } from "../packages/contracts/src/notification-route.ts";
function browserStore() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
}
const session = {
  access_token: "synthetic-access",
  refresh_token: "synthetic-refresh",
};
const options = (store = browserStore()) => ({
  development: true,
  pageOrigin: "http://localhost:8088",
  apiURL: "http://127.0.0.1:4100/api",
  storage: () => store,
});
it("restores a local preview session after controller recreation and persists logout", async () => {
  const config = options();
  const first = new SessionController(webPreviewSessionStorage(config));
  await first.restore();
  await first.persist({ ...session, metadata: "must not persist" } as any);
  expect([...config.storage().values.values()][0]).toBe(
    JSON.stringify(session),
  );
  const reloaded = new SessionController(webPreviewSessionStorage(config));
  await reloaded.restore();
  expect(reloaded.getSnapshot().session).toEqual(session);
  await reloaded.persist(null);
  const loggedOut = new SessionController(webPreviewSessionStorage(config));
  await loggedOut.restore();
  expect(loggedOut.getSnapshot().session).toBeNull();
});
it("isolates tabs and different backend namespaces", async () => {
  const a = options(),
    b = options();
  await webPreviewSessionStorage(a)!.write(JSON.stringify(session));
  expect(await webPreviewSessionStorage(b)!.read()).toBeNull();
  expect(
    await webPreviewSessionStorage({
      ...a,
      apiURL: "http://127.0.0.1:4101/api",
    })!.read(),
  ).toBeNull();
  expect(
    await webPreviewSessionStorage({
      ...a,
      apiURL: "http://127.0.0.1:4100/other",
    })!.read(),
  ).toBeNull();
});
it.each([
  { development: false },
  { pageOrigin: "https://example.com" },
  { apiURL: "https://example.com/api" },
  { pageOrigin: "http://localhost.attacker.test" },
  { apiURL: "http://user:pass@localhost/api" },
  { pageOrigin: "file:///tmp/page" },
  { pageOrigin: "invalid" },
])(
  "disables preview storage outside its explicit local development scope %j",
  (override) => {
    const getter = vi.fn(() => browserStore());
    expect(
      webPreviewSessionStorage({ ...options(), ...override, storage: getter }),
    ).toBeNull();
    expect(getter).not.toHaveBeenCalled();
  },
);
it("fails closed for unavailable storage and corrupt records, without dropping recoverable data", async () => {
  const cfg = options();
  const controller = new SessionController(
    webPreviewSessionStorage({
      ...cfg,
      storage: () => {
        throw new Error("SecurityError");
      },
    }),
  );
  await controller.restore();
  expect(controller.getSnapshot()).toMatchObject({
    session: null,
    storageIssue: "restore",
  });
  const adapter = webPreviewSessionStorage(cfg)!;
  await adapter.write("malformed");
  const corrupt = new SessionController(adapter);
  await corrupt.restore();
  expect(corrupt.getSnapshot()).toMatchObject({
    session: null,
    storageIssue: null,
    restored: true,
  });
  expect(await adapter.read()).toBeNull();
});
it("clears in-memory access and blocks when browser storage writes or removals fail", async () => {
  const store = browserStore();
  const controller = new SessionController(
    webPreviewSessionStorage(options(store)),
  );
  await controller.restore();
  await controller.persist(session);
  store.removeItem = () => {
    throw new Error("Blocked");
  };
  await expect(controller.persist(null)).rejects.toThrow("Secure storage");
  expect(controller.getSnapshot()).toMatchObject({
    session: null,
    storageIssue: "clear",
  });
});
it("preserves only the exact credentials-section destination from notifications", () => {
  expect(mobileNotificationRoute("/profile?section=credentials")).toBe(
    "/profile?section=credentials",
  );
  for (const href of [
    "/profile?section=credentials&next=https://example.com",
    "/profile?section=unknown",
    "https://example.com/profile?section=credentials",
  ])
    expect(mobileNotificationRoute(href)).toBe("/profile");
});
