import { useEffect } from "react";
import { AppState } from "react-native";
import { router } from "expo-router";
import { useSession } from "./session";
import { pushAdapter, listenPush } from "../push-runtime";
import { syncPush, pushNotificationId } from "../push-client";
import { mobileNotificationRoute } from "@pitchside/contracts/notification-route";
import { createPushRefresh } from "../push-refresh";
export function PushLifecycle() {
  const { me, request, generation, isCurrentSession, invalidateData } =
    useSession();
  useEffect(() => {
    if (!me?.id || me.admin_mfa_required) return;
    let active = true,
      busy = false;
    const current = () => active && isCurrentSession();
    const updates = createPushRefresh({
      userId: me.id,
      isCurrent: current,
      refresh: invalidateData,
      foreground: AppState.currentState === "active",
    });
    const sync = async (token?: {
      platform: "ios" | "android";
      token: string;
    }) => {
      if (busy || !current() || !pushAdapter.supported) return;
      busy = true;
      try {
        await syncPush(pushAdapter, request, token, current);
      } catch {
        /* Retry on foreground; never re-enable a remotely disabled registration. */
      } finally {
        busy = false;
      }
    };
    if (AppState.currentState === "active") void sync();
    const app = AppState.addEventListener("change", (state) => {
      updates.setForeground(state === "active");
      if (state === "active") void sync();
    });
    const remove = listenPush(
      (token) => void sync(token),
      (data) => {
        const id = pushNotificationId(data, me.id);
        if (!id || !current()) return;
        void request(`/v1/notifications/${id}`)
          .then((n) => {
            if (current()) router.push(mobileNotificationRoute(n.href) as any);
          })
          .catch(() => {});
      },
      updates.receive,
    );
    return () => {
      active = false;
      updates.dispose();
      app.remove();
      remove();
    };
  }, [
    me?.id,
    me?.admin_mfa_required,
    request,
    generation,
    isCurrentSession,
    invalidateData,
  ]);
  return null;
}
