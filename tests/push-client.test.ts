import { it, expect, vi } from "vitest";
import {
  enablePush,
  syncPush,
  pushNotificationId,
  normalizePushPermission,
  type PushAdapter,
} from "../apps/mobile/src/push-client.ts";
it("reports an OS denial even when the OS allows asking again", () => {
  expect(normalizePushPermission({ granted: false, status: "denied" })).toBe(
    "denied",
  );
  expect(
    normalizePushPermission({ granted: false, status: "undetermined" }),
  ).toBe("undetermined");
  expect(normalizePushPermission({ granted: true, status: "granted" })).toBe(
    "granted",
  );
  expect(
    normalizePushPermission({
      granted: false,
      status: "denied",
      provisional: true,
    }),
  ).toBe("granted");
});
const proof = {
  installation_id: "3e6bbcc2-1a7e-44bf-97be-9132a36dc78a",
  installation_secret: "b".repeat(64),
  device_id: "ef9092e8-1b67-454e-a058-c32b7cff7b98",
};
function fixture() {
  const adapter: PushAdapter = {
    supported: true,
    permission: vi.fn(async () => "granted" as const),
    proof: vi.fn(async () => proof),
    remember: vi.fn(async () => {}),
    token: vi.fn(async () => ({
      platform: "android" as const,
      token: "native-offline-token",
    })),
  };
  const request = vi.fn(async (_path: string, method?: string, _body?: any) =>
    method
      ? { id: proof.device_id, delivery_configured: false }
      : {
          devices: [
            {
              id: proof.device_id,
              enabled: true,
              current_session: true,
              revision: 4,
            },
          ],
        },
  );
  return { adapter, request };
}
it("permission denial never requests a native token or sends a registration", async () => {
  const { adapter, request } = fixture();
  adapter.permission = async () => "denied";
  expect(await enablePush(adapter, request)).toMatchObject({
    registered: false,
    permission: "denied",
  });
  expect(adapter.token).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});
it("explicit enable stores only the device reference after registration", async () => {
  const { adapter, request } = fixture();
  expect(await enablePush(adapter, request)).toMatchObject({
    registered: true,
    delivery_configured: false,
  });
  expect(request).toHaveBeenCalledWith(
    "/v1/devices",
    "POST",
    expect.objectContaining({
      intent: "enable",
      installation_secret: proof.installation_secret,
    }),
  );
  expect(adapter.remember).toHaveBeenCalledWith(proof);
});
it("provider setup failure leaves registration disabled without inventing a token", async () => {
  const { adapter, request } = fixture();
  adapter.token = async () => {
    throw Error("provider unavailable");
  };
  await expect(enablePush(adapter, request)).rejects.toThrow(
    "provider unavailable",
  );
  expect(request).not.toHaveBeenCalled();
});
it("denied OS permission disables a current registration with its revision", async () => {
  const { adapter, request } = fixture();
  adapter.permission = async () => "denied";
  await syncPush(adapter, request);
  expect(request).toHaveBeenLastCalledWith(
    `/v1/devices/${proof.device_id}/disable`,
    "POST",
    { revision: 4 },
  );
  expect(adapter.token).not.toHaveBeenCalled();
});
it("remote disable and another-session binding cannot be auto-enabled", async () => {
  for (const change of [
    { enabled: false, current_session: true },
    { enabled: true, current_session: false },
  ]) {
    const { adapter, request } = fixture();
    request.mockResolvedValue({
      devices: [{ id: proof.device_id, ...change, revision: 4 }],
    } as any);
    await syncPush(adapter, request);
    expect(request).toHaveBeenCalledTimes(1);
    expect(adapter.token).not.toHaveBeenCalled();
  }
});
it("token listener uses its supplied rotation without recursively requesting a token", async () => {
  const { adapter, request } = fixture();
  await syncPush(adapter, request, {
    platform: "android",
    token: "rotated-token",
  });
  expect(adapter.token).not.toHaveBeenCalled();
  expect(request).toHaveBeenLastCalledWith(
    "/v1/devices",
    "POST",
    expect.objectContaining({
      token: "rotated-token",
      intent: "refresh",
      revision: 4,
    }),
  );
});
it("account change during permission request blocks registration under the new session", async () => {
  const { adapter, request } = fixture();
  let active = true;
  adapter.permission = async () => {
    active = false;
    return "granted";
  };
  await expect(enablePush(adapter, request, () => active)).rejects.toThrow(
    "sign-in changed",
  );
  expect(request).not.toHaveBeenCalled();
});
it("account change during token refresh blocks mutation", async () => {
  const { adapter, request } = fixture();
  let active = true;
  adapter.token = async () => {
    active = false;
    return { platform: "android", token: "rotated" };
  };
  await expect(
    syncPush(adapter, request, undefined, () => active),
  ).rejects.toThrow("sign-in changed");
  expect(request).toHaveBeenCalledTimes(1);
});
it("accepts only this account notification IDs and ignores provider hrefs", () => {
  const d = {
    kind: "pitchside.notification.v1",
    recipientId: "owner",
    notificationId: proof.device_id,
    href: "https://malicious.invalid",
  };
  expect(pushNotificationId(d, "owner")).toBe(proof.device_id);
  expect(pushNotificationId(d, "other")).toBeNull();
  expect(
    pushNotificationId(
      { ...d, notificationId: "https://malicious.invalid" },
      "owner",
    ),
  ).toBeNull();
  expect(pushNotificationId(null, "owner")).toBeNull();
});
