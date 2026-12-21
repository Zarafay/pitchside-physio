import { webPreviewSessionStorage } from "../web-preview-session";
import { clearTemporaryExport } from "../features/export-file";
import { clearTemporaryCaseFiles } from "../features/case-file-device";
import React, {
  createContext,
  useContext,
  useEffect,
  useState,
  useCallback,
  useSyncExternalStore,
} from "react";
import { Platform } from "react-native";
import * as SecureStore from "expo-secure-store";
import { SessionController } from "../session-controller";
import { createSessionClient } from "../session-request";
import { mobileConnection, mobileApiURL } from "../api-url";
type SessionValue = ReturnType<SessionController["getSnapshot"]> &
  ReturnType<typeof createSessionClient> & {
    me: any;
    setMe(value: any): void;
    persist: SessionController["persist"];
    retryStorage: SessionController["retryStorage"];
    dismissNotice(): void;
    isCurrentSession(): boolean;
    invalidateData(): void;
  };
const SessionContext = createContext<SessionValue | null>(null);
export function SessionProvider({ children }: { children: React.ReactNode }) {
  const [controller] = useState(
    () =>
      new SessionController(
        Platform.OS === "web"
          ? webPreviewSessionStorage({
              development: __DEV__,
              pageOrigin:
                typeof window === "undefined" ? "" : window.location.origin,
              apiURL: mobileApiURL,
              storage: () => window.sessionStorage,
            })
          : {
              read: () => SecureStore.getItemAsync(mobileConnection.sessionKey),
              write: (value) =>
                SecureStore.setItemAsync(mobileConnection.sessionKey, value),
              remove: () =>
                SecureStore.deleteItemAsync(mobileConnection.sessionKey),
            },
      ),
  );
  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  const [client] = useState(() =>
    createSessionClient(controller, mobileApiURL),
  );
  const [profile, setProfile] = useState<{
    generation: number;
    value: any;
  } | null>(null);
  const generation = snapshot.generation;
  useEffect(() => {
    void clearTemporaryCaseFiles().catch(() => {});
  }, [generation]);
  const isCurrentSession = useCallback(
    () => controller.isCurrentSession(generation),
    [controller, generation],
  );
  const invalidateData = useCallback(
    () => controller.invalidateData(generation),
    [controller, generation],
  );
  const me =
    profile?.generation === generation && snapshot.session
      ? profile.value
      : null;
  const setMe = useCallback(
    (value: any) => {
      if (controller.getSnapshot().generation === generation)
        setProfile({ generation, value });
    },
    [controller, generation],
  );
  useEffect(() => {
    void clearTemporaryExport().catch(() => {});
    void controller.restore();
  }, [controller]);
  return (
    <SessionContext.Provider
      value={{
        ...snapshot,
        me,
        setMe,
        ...client,
        persist: controller.persist,
        retryStorage: controller.retryStorage,
        dismissNotice: () => controller.setNotice(""),
        isCurrentSession,
        invalidateData,
      }}
    >
      {children}
    </SessionContext.Provider>
  );
}
export function useSession() {
  const value = useContext(SessionContext);
  if (!value) throw new Error("SessionProvider is required.");
  return value;
}
