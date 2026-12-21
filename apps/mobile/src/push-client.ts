export type DeviceProof = {
  installation_id: string;
  installation_secret: string;
  device_id?: string;
};
export type PushPermission =
  "granted" | "denied" | "undetermined" | "unsupported";
export function normalizePushPermission(p: {
  granted: boolean;
  status: string;
  provisional?: boolean;
}): PushPermission {
  if (p.granted || p.provisional) return "granted";
  return p.status === "denied" ? "denied" : "undetermined";
}
export type PushAdapter = {
  supported: boolean;
  proof(create: boolean): Promise<DeviceProof | null>;
  remember(value: DeviceProof): Promise<void>;
  permission(prompt: boolean): Promise<PushPermission>;
  token(): Promise<{ platform: "ios" | "android"; token: string }>;
};
export type PushRequest = (
  path: string,
  method?: string,
  data?: any,
) => Promise<any>;
export async function enablePush(
  adapter: PushAdapter,
  request: PushRequest,
  isCurrent: () => boolean = () => true,
) {
  if (!adapter.supported)
    throw Error("Enable push notifications from the Android or iOS app.");
  const guard = () => {
    if (!isCurrent())
      throw Error("Your sign-in changed. Open notification settings again.");
  };
  guard();
  const permission = await adapter.permission(true);
  guard();
  if (permission !== "granted")
    return { permission, registered: false, delivery_configured: false };
  const proof = await adapter.proof(true);
  if (!proof) throw Error("Device secure storage is unavailable.");
  guard();
  const token = await adapter.token();
  guard();
  const result = await request("/v1/devices", "POST", {
    installation_id: proof.installation_id,
    installation_secret: proof.installation_secret,
    ...token,
    permission: "granted",
    intent: "enable",
  });
  guard();
  await adapter.remember({ ...proof, device_id: result.id });
  return {
    permission,
    registered: true,
    delivery_configured: result.delivery_configured,
  };
}
export async function syncPush(
  adapter: PushAdapter,
  request: PushRequest,
  rotated?: { platform: "ios" | "android"; token: string },
  isCurrent: () => boolean = () => true,
) {
  const guard = () => {
    if (!isCurrent()) throw Error("Your sign-in changed.");
  };
  guard();
  if (!adapter.supported) return;
  const proof = await adapter.proof(false);
  if (!proof?.device_id) return;
  guard();
  const { devices } = await request("/v1/devices");
  guard();
  const d = devices.find((x: any) => x.id === proof.device_id);
  // Remote disable, sign-out and account switches require a fresh user opt-in.
  if (!d?.enabled || !d.current_session) return;
  if ((await adapter.permission(false)) !== "granted") {
    guard();
    await request(`/v1/devices/${d.id}/disable`, "POST", {
      revision: d.revision,
    });
    return;
  }
  const token = rotated ?? (await adapter.token());
  guard();
  await request("/v1/devices", "POST", {
    installation_id: proof.installation_id,
    installation_secret: proof.installation_secret,
    ...token,
    permission: "granted",
    intent: "refresh",
    revision: d.revision,
  });
}
export function pushNotificationId(
  data: unknown,
  userId: string,
): string | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const d = data as Record<string, unknown>;
  return d.kind === "pitchside.notification.v1" &&
    d.recipientId === userId &&
    typeof d.notificationId === "string" &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(
      d.notificationId,
    )
    ? d.notificationId
    : null;
}
