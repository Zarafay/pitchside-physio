import React, { useEffect, useRef, useState } from "react";
import {
  View,
  Text,
  TextInput,
  Pressable,
  StyleSheet,
  Platform,
} from "react-native";
import { randomUUID } from "expo-crypto";
import { saveAccountExport, clearTemporaryExport } from "./export-file";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
export function AccountExport({ request }: { request: Request }) {
  const [password, setPassword] = useState(""),
    [archive, setArchive] = useState<any>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [message, setMessage] = useState("");
  const key = useRef<string | null>(null);
  useEffect(() => {
    let live = true;
    void clearTemporaryExport().catch(() => {});
    void request("/v1/me/exports")
      .then((x) => {
        if (live) setArchive(x[0] ?? null);
      })
      .catch((e) => {
        if (live) setError(e.message);
      });
    return () => {
      live = false;
    };
  }, [request]);
  async function act(download: boolean) {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      if (download) {
        const data = await request(
          `/v1/me/exports/${archive.id}/download`,
          "POST",
          { password },
        );
        const outcome = await saveAccountExport(data);
        setMessage(
          outcome === "cancelled"
            ? "Saving cancelled. No export file was saved."
            : outcome === "saved"
              ? "Export saved in your selected folder. Keep this copy private."
              : "Export opened for saving. Keep any saved copy private.",
        );
      } else {
        key.current ??= randomUUID();
        const ready = await request("/v1/me/exports", "POST", {
          password,
          request_key: key.current,
        });
        setArchive(ready);
        key.current = null;
        setMessage("Export prepared. Confirm your password to download.");
      }
    } catch (e: any) {
      setError(e.message);
      if (e.status === 410) {
        key.current = null;
        setArchive(null);
      }
    } finally {
      setPassword("");
      setBusy(false);
    }
  }
  return (
    <View style={s.card}>
      <Text style={s.title}>Your account data</Text>
      <Text style={s.body}>
        Download a JSON copy of your profile, activity and contributions. Other
        people’s private details and internal notes are excluded. Clean
        credential documents are available separately in your profile.
      </Text>
      <Text style={s.body}>
        Archives expire after 30 minutes. Preparing another replaces the
        previous archive. For a broader privacy request, contact
        Pitchside through the support form.
      </Text>
      {Platform.OS === "android" && (
        <Text style={s.body}>
          When saving, choose or create a dedicated private folder on your
          device. Android asks you to allow access to that folder. Your saved
          copy stays there until you remove it.
        </Text>
      )}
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
      {archive && (
        <Text style={s.body}>
          Export available until{" "}
          {new Date(archive.expires_at).toLocaleString("en-IE", {
            timeZone: "Europe/Dublin",
          })}{" "}
          (Ireland).
        </Text>
      )}
      <Text style={s.label}>Confirm password for account export</Text>
      <TextInput
        accessibilityLabel="Confirm password for account export"
        secureTextEntry
        autoComplete="current-password"
        autoCapitalize="none"
        autoCorrect={false}
        value={password}
        onChangeText={setPassword}
        editable={!busy}
        style={s.input}
      />
      {[false, ...(archive ? [true] : [])].map((download) => (
        <Pressable
          key={String(download)}
          accessibilityRole="button"
          accessibilityState={{ disabled: busy || !password }}
          disabled={busy || !password}
          onPress={() => void act(download)}
          style={[s.button, (busy || !password) && { opacity: 0.5 }]}
        >
          <Text style={s.buttonText}>
            {download ? "Download account export" : "Prepare account export"}
          </Text>
        </Pressable>
      ))}
    </View>
  );
}
const s = StyleSheet.create({
  card: {
    backgroundColor: "white",
    padding: 20,
    borderRadius: 12,
    marginVertical: 16,
  },
  title: {
    fontSize: 21,
    fontWeight: "700",
    color: "#15211D",
    marginBottom: 16,
  },
  body: { fontSize: 14, lineHeight: 22, color: "#65765f", marginBottom: 14 },
  label: { fontSize: 15, fontWeight: "600", color: "#15211D" },
  input: {
    borderWidth: 1,
    borderColor: "#cbd4ca",
    borderRadius: 8,
    padding: 12,
    marginVertical: 12,
  },
  button: {
    backgroundColor: "#15211D",
    padding: 14,
    borderRadius: 9,
    marginTop: 10,
  },
  buttonText: { color: "white", fontWeight: "700", textAlign: "center" },
  error: { color: "#a33131", marginBottom: 12 },
});
