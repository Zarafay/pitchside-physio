import { Platform } from "react-native";
import * as Notifications from "expo-notifications";
import {
  IosAuthorizationStatus,
  AndroidImportance,
  AndroidNotificationVisibility,
} from "expo-notifications";
import * as SecureStore from "expo-secure-store";
import * as Crypto from "expo-crypto";
import {
  normalizePushPermission,
  type PushAdapter,
  type DeviceProof,
  type PushPermission,
} from "./push-client";
import { mobileConnection } from "./api-url";
const key = mobileConnection.deviceKey;
let creating: Promise<DeviceProof> | null = null;
const normalize = (
  p: Notifications.NotificationPermissionsStatus,
): PushPermission =>
  normalizePushPermission({
    ...p,
    provisional: p.ios?.status === IosAuthorizationStatus.PROVISIONAL,
  });
function proofValid(v: any): v is DeviceProof {
  return (
    v &&
    /^[a-f0-9-]{36}$/i.test(v.installation_id) &&
    /^[a-f0-9]{64}$/.test(v.installation_secret) &&
    (!v.device_id || /^[a-f0-9-]{36}$/i.test(v.device_id))
  );
}
export const pushAdapter: PushAdapter = {
  supported: Platform.OS === "ios" || Platform.OS === "android",
  async proof(create) {
    const raw = await SecureStore.getItemAsync(key);
    if (raw) {
      let v;
      try {
        v = JSON.parse(raw);
      } catch {
        throw Error("Device notification storage needs recovery.");
      }
      if (!proofValid(v))
        throw Error("Device notification storage needs recovery.");
      return v;
    }
    if (!create) return null;
    creating ??= (async () => {
      const v = {
        installation_id: Crypto.randomUUID(),
        installation_secret: Array.from(
          await Crypto.getRandomBytesAsync(32),
          (b) => b.toString(16).padStart(2, "0"),
        ).join(""),
      };
      await SecureStore.setItemAsync(key, JSON.stringify(v), {
        keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
      });
      return v;
    })();
    try {
      return await creating;
    } finally {
      creating = null;
    }
  },
  async remember(v) {
    await SecureStore.setItemAsync(key, JSON.stringify(v), {
      keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    });
  },
  async permission(prompt) {
    if (prompt && Platform.OS === "android")
      await Notifications.setNotificationChannelAsync("pitchside-updates", {
        name: "Pitchside updates",
        importance: AndroidImportance.DEFAULT,
        lockscreenVisibility: AndroidNotificationVisibility.PRIVATE,
      });
    let p = await Notifications.getPermissionsAsync();
    if (prompt && normalize(p) !== "granted" && p.canAskAgain)
      p = await Notifications.requestPermissionsAsync({
        ios: { allowAlert: true, allowBadge: true, allowSound: true },
      });
    return normalize(p);
  },
  async token() {
    try {
      const t = await Notifications.getDevicePushTokenAsync();
      if (
        (t.type !== "ios" && t.type !== "android") ||
        typeof t.data !== "string"
      )
        throw Error("Invalid token");
      return { platform: t.type, token: t.data };
    } catch {
      throw Error(
        "Notification permission is saved, but this development build has no configured push provider. Your inbox and email still work.",
      );
    }
  },
};
export function listenPush(
  onToken: (token: { platform: "ios" | "android"; token: string }) => void,
  onOpen: (data: unknown) => void,
  onReceive: (data: unknown) => void,
) {
  // Foreground contents are loaded from the authenticated inbox, never displayed
  // from an untrusted provider payload. Background payloads must remain generic.
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldPlaySound: false,
      shouldSetBadge: false,
      shouldShowBanner: false,
      shouldShowList: false,
    }),
  });
  const token = Notifications.addPushTokenListener((t) => {
    if (
      (t.type === "ios" || t.type === "android") &&
      typeof t.data === "string"
    )
      onToken({ platform: t.type, token: t.data });
  });
  const open = (r: Notifications.NotificationResponse) => {
    onOpen(r.notification.request.content.data);
    void Notifications.clearLastNotificationResponseAsync().catch(() => {});
  };
  const response = Notifications.addNotificationResponseReceivedListener(open);
  const received = Notifications.addNotificationReceivedListener(
    (notification) => onReceive(notification.request.content.data),
  );
  let active = true;
  void Notifications.getLastNotificationResponseAsync()
    .then((r) => {
      if (active && r) open(r);
    })
    .catch(() => {});
  return () => {
    active = false;
    token.remove();
    response.remove();
    received.remove();
  };
}
