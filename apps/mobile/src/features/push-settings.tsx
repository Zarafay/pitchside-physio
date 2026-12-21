import { hosted } from "../api-url";
import React, { useState, useEffect, useCallback, useRef } from "react";
import { View, Text, Pressable, StyleSheet, Linking } from "react-native";
import { pushAdapter } from "../push-runtime";
import {
  enablePush,
  type PushRequest,
  type PushPermission,
} from "../push-client";
export function PushSettings({ request }: { request: PushRequest }) {
  const [devices, setDevices] = useState<any[]>([]),
    [permission, setPermission] = useState<PushPermission>("unsupported"),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState(""),
    [error, setError] = useState("");
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const refresh = useCallback(async () => {
    if (!mounted.current) return;
    const [r, p] = await Promise.all([
      request("/v1/devices"),
      pushAdapter.permission(false),
    ]);
    if (mounted.current) {
      setDevices(r.devices);
      setPermission(p);
    }
  }, [request]);
  useEffect(() => {
    let live = true;
    void Promise.all([request("/v1/devices"), pushAdapter.permission(false)])
      .then(([r, p]) => {
        if (live) {
          setDevices(r.devices);
          setPermission(p);
        }
      })
      .catch(() => {
        if (live)
          setError("Could not load notification devices. Try refreshing.");
      });
    return () => {
      live = false;
    };
  }, [request]);
  const act = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError("");
    setMessage("");
    let actionError = "";
    try {
      await fn();
    } catch (e: any) {
      actionError = e.message;
    } finally {
      // Permission may change even when native token retrieval fails.
      try {
        await refresh();
      } catch {
        actionError ||= "Could not refresh notification devices. Try again.";
      }
      if (mounted.current) {
        setError(actionError);
        setBusy(false);
      }
    }
  };
  const button = (title: string, onPress: () => void) => (
    <Pressable
      accessibilityRole="button"
      disabled={busy}
      onPress={onPress}
      style={[s.button, busy && { opacity: 0.5 }]}
    >
      <Text style={s.buttonText}>{title}</Text>
    </Pressable>
  );
  return (
    <View style={s.card}>
      <Text style={s.heading}>Push notifications</Text>
      <Text style={s.body}>
        Choose which devices may receive updates. Lock-screen alerts contain no
        private message or booking details.
      </Text>
      <Text style={s.body}>
        {hosted
          ? "Push delivery is unavailable. Check your in-app inbox and account email for updates."
          : "Push delivery is unavailable in local preview."}
      </Text>
      {!!error && (
        <Text accessibilityRole="alert" style={s.error}>
          {error}
        </Text>
      )}
      {!!message && (
        <Text accessibilityLiveRegion="polite" style={s.body}>
          {message}
        </Text>
      )}
      {pushAdapter.supported ? (
        <>
          <Text style={s.body}>Device permission: {permission}</Text>
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            style={[s.button, busy && { opacity: 0.5 }]}
            onPress={() =>
              void act(async () => {
                const r = await enablePush(
                  pushAdapter,
                  request,
                  () => mounted.current,
                );
                if (!mounted.current) return;
                setPermission(r.permission);
                setMessage(
                  r.registered
                    ? "Device registered. Remote delivery is not configured yet."
                    : "Notifications were not allowed. You can change this in device settings.",
                );
              })
            }
          >
            <Text style={s.buttonText}>Enable on this device</Text>
          </Pressable>
          {permission === "denied" &&
            button(
              "Open device settings",
              () =>
                void Linking.openSettings().catch(() =>
                  setError("Could not open device settings."),
                ),
            )}
        </>
      ) : (
        <Text style={s.body}>
          Device registration is unavailable in this preview.
        </Text>
      )}
      {button("Refresh notification devices", () => void act(async () => {}))}
      {devices.length === 0 ? (
        <Text style={s.body}>No registered devices.</Text>
      ) : (
        devices.map((d) => (
          <View key={d.id} style={s.device}>
            <Text style={s.label}>
              {d.platform === "ios" ? "iOS" : "Android"}
              {d.current_session ? " · This sign-in" : ""}
            </Text>
            <Text style={s.body}>
              {!d.enabled
                ? "Off"
                : d.expired
                  ? "Registration expired"
                  : "Registered"}{" "}
              · Updated {new Date(d.updated_at).toLocaleDateString("en-IE")}
            </Text>
            {d.enabled &&
              button(
                `Turn off ${d.platform} device`,
                () =>
                  void act(async () => {
                    await request(`/v1/devices/${d.id}/disable`, "POST", {
                      revision: d.revision,
                    });
                    setMessage("Notifications turned off for that device.");
                  }),
              )}
          </View>
        ))
      )}
    </View>
  );
}
const s = StyleSheet.create({
  card: {
    backgroundColor: "white",
    padding: 20,
    borderRadius: 16,
    gap: 12,
    marginVertical: 16,
  },
  heading: { fontSize: 21, fontWeight: "700", color: "#15211D" },
  label: { fontSize: 16, fontWeight: "700", color: "#15211D" },
  body: { fontSize: 15, lineHeight: 23, color: "#304a3c" },
  error: { color: "#a23226", fontSize: 15 },
  button: { backgroundColor: "#15211D", padding: 14, borderRadius: 10 },
  buttonText: { color: "white", fontWeight: "700", textAlign: "center" },
  device: {
    borderTopWidth: 1,
    borderTopColor: "#e1e7e0",
    paddingTop: 14,
    gap: 8,
  },
});
