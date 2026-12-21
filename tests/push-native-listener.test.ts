import { beforeEach, expect, it, vi } from "vitest";

const native = vi.hoisted(() => {
  const callbacks = new Map<string, (value: any) => void>();
  const removals = new Map<string, ReturnType<typeof vi.fn>>();
  const listener = (name: string) =>
    vi.fn((fn: (value: any) => void) => {
      callbacks.set(name, fn);
      const remove = vi.fn(() => {
        callbacks.delete(name);
      });
      removals.set(name, remove);
      return { remove };
    });
  return {
    callbacks,
    removals,
    token: listener("token"),
    received: listener("received"),
    response: listener("response"),
    last: vi.fn(async (): Promise<any> => null),
    clear: vi.fn(async () => {}),
    handler: vi.fn(),
  };
});
vi.mock("react-native", () => ({ Platform: { OS: "android" } }));
vi.mock("expo-secure-store", () => ({}));
vi.mock("expo-crypto", () => ({}));
vi.mock("expo-notifications", () => ({
  IosAuthorizationStatus: { PROVISIONAL: 3 },
  AndroidImportance: { DEFAULT: 3 },
  AndroidNotificationVisibility: { PRIVATE: 0 },
  setNotificationHandler: native.handler,
  addPushTokenListener: native.token,
  addNotificationReceivedListener: native.received,
  addNotificationResponseReceivedListener: native.response,
  getLastNotificationResponseAsync: native.last,
  clearLastNotificationResponseAsync: native.clear,
}));
// Native declarations are checked by mobile/tsconfig. Keep their global Fetch
// declarations out of the Node/API test compilation; Vitest loads the real file.
const nativeAdapterPath: string = "../apps/mobile/src/push-adapter.native.ts";
const { listenPush } = (await import(nativeAdapterPath)) as {
  listenPush(
    token: (value: { platform: "ios" | "android"; token: string }) => void,
    open: (data: unknown) => void,
    received: (data: unknown) => void,
  ): () => void;
};
beforeEach(() => {
  vi.clearAllMocks();
  native.callbacks.clear();
  native.removals.clear();
  native.last.mockResolvedValue(null);
});

it("routes actual native received callbacks to refresh without navigating or displaying provider contents", async () => {
  const received = vi.fn(),
    open = vi.fn();
  const remove = listenPush(vi.fn(), open, received);
  const data = {
    kind: "pitchside.notification.v1",
    notificationId: "synthetic-id",
  };
  native.callbacks.get("received")!({
    request: { content: { data, title: "untrusted", body: "untrusted" } },
  });
  expect(received).toHaveBeenCalledWith(data);
  expect(open).not.toHaveBeenCalled();
  expect(await native.handler.mock.calls[0][0].handleNotification()).toEqual({
    shouldPlaySound: false,
    shouldSetBadge: false,
    shouldShowBanner: false,
    shouldShowList: false,
  });
  remove();
});

it("keeps explicit opens and token rotation separate and removes all native subscriptions", () => {
  const token = vi.fn(),
    received = vi.fn(),
    open = vi.fn();
  const remove = listenPush(token, open, received);
  native.callbacks.get("token")!({ type: "android", data: "rotated-token" });
  native.callbacks.get("response")!({
    notification: {
      request: { content: { data: { notificationId: "owned-id" } } },
    },
  });
  expect(token).toHaveBeenCalledWith({
    platform: "android",
    token: "rotated-token",
  });
  expect(open).toHaveBeenCalledWith({ notificationId: "owned-id" });
  expect(received).not.toHaveBeenCalled();
  expect(native.clear).toHaveBeenCalledTimes(1);
  remove();
  for (const name of ["token", "received", "response"])
    expect(native.removals.get(name)).toHaveBeenCalledTimes(1);
  expect(native.callbacks.size).toBe(0);
});

it("ignores a last-notification promise that resolves after the listener's session is disposed", async () => {
  let resolve!: (value: any) => void;
  native.last.mockReturnValue(
    new Promise((done) => {
      resolve = done;
    }),
  );
  const open = vi.fn();
  const remove = listenPush(vi.fn(), open, vi.fn());
  remove();
  resolve({
    notification: {
      request: { content: { data: { notificationId: "old-account-id" } } },
    },
  });
  await Promise.resolve();
  expect(open).not.toHaveBeenCalled();
  expect(native.clear).not.toHaveBeenCalled();
});
