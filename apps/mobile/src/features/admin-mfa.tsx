import React, { useEffect, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";

export function AdminMFA({
  request,
  persist,
  onSignOut,
}: {
  request: (path: string, method?: string, data?: any) => Promise<any>;
  persist: (session: any) => Promise<void>;
  onSignOut: () => Promise<void>;
}) {
  const [data, setData] = useState<any>(null);
  const [setup, setSetup] = useState<any>(null);
  const [selected, setSelected] = useState("");
  const [name, setName] = useState("My mobile authenticator");
  const [code, setCode] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void request("/auth/mfa")
      .then((d) => {
        if (active) setData(d);
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [request]);
  const verified =
    data?.factors.filter((f: any) => f.status === "verified") || [];
  const factorId = setup?.id || selected || verified[0]?.id;
  async function act(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  const button = (title: string, onPress: () => void, secondary = false) => (
    <Pressable
      accessibilityRole="button"
      disabled={busy}
      onPress={onPress}
      style={[s.button, secondary && s.secondary, busy && { opacity: 0.5 }]}
    >
      <Text style={[s.buttonText, secondary && s.secondaryText]}>{title}</Text>
    </Pressable>
  );
  return (
    <>
      <Text style={s.title}>Secure staff access.</Text>
      <Text style={s.body}>
        Use a code from your authenticator app to open your staff workspace.
      </Text>
      {!!error && (
        <Text accessibilityRole="alert" style={s.error}>
          {error}
        </Text>
      )}
      {!data ? (
        <ActivityIndicator color="#15211D" />
      ) : (
        <View style={s.card}>
          {setup ? (
            <>
              <Text style={s.label}>Add an account in your authenticator</Text>
              <Text style={s.body}>
                Choose manual setup, name it Pitchside Physio and select a
                time-based code. Keep the setup key private.
              </Text>
              {button(
                showKey ? "Hide setup key" : "Show setup key",
                () => setShowKey(!showKey),
                true,
              )}
              {showKey && (
                <Text selectable style={s.key}>
                  {setup.secret}
                </Text>
              )}
            </>
          ) : verified.length ? (
            verified.map((f: any) => (
              <View key={f.id}>
                {button(
                  `${factorId === f.id ? "✓ " : ""}${f.friendly_name || "Authenticator app"}`,
                  () => setSelected(f.id),
                  true,
                )}
              </View>
            ))
          ) : (
            <>
              <Text style={s.label}>Authenticator name</Text>
              <TextInput
                accessibilityLabel="Authenticator name"
                value={name}
                onChangeText={setName}
                maxLength={60}
                style={s.input}
                editable={!busy}
              />
              {button("Set up authenticator", () =>
                act(async () => {
                  const result = await request("/auth/mfa/enroll", "POST", {
                    name,
                  });
                  setSetup(result);
                  setData(await request("/auth/mfa"));
                }),
              )}
            </>
          )}
          {!!factorId && (
            <>
              <Text style={s.label}>Authenticator code</Text>
              <TextInput
                accessibilityLabel="Authenticator code"
                value={code}
                onChangeText={(v) => setCode(v.replace(/\D/g, "").slice(0, 6))}
                keyboardType="number-pad"
                autoComplete="one-time-code"
                maxLength={6}
                style={s.input}
                editable={!busy}
              />
              {button("Verify & open workspace", () =>
                act(async () => {
                  const result = await request("/auth/mfa/verify", "POST", {
                    factor_id: factorId,
                    code,
                    native: true,
                  });
                  setSetup(null);
                  setCode("");
                  setShowKey(false);
                  await persist(result.session);
                }),
              )}
            </>
          )}
          {data.factors
            .filter((f: any) => f.status === "unverified")
            .map((f: any) => (
              <View key={f.id}>
                <Text style={s.body}>
                  Unfinished setup: {f.friendly_name || "Authenticator"}
                </Text>
                {button(
                  "Cancel unfinished setup",
                  () =>
                    act(async () => {
                      await request(
                        `/auth/mfa/factors/${f.id}/cancel`,
                        "POST",
                        {},
                      );
                      if (setup?.id === f.id) {
                        setSetup(null);
                        setCode("");
                        setShowKey(false);
                      }
                      setData(await request("/auth/mfa"));
                    }),
                  true,
                )}
              </View>
            ))}
          <Text style={s.body}>
            If you lost your authenticator, contact the platform owner for an
            account recovery review.
          </Text>
        </View>
      )}
      {button("Sign out", () => act(onSignOut), true)}
    </>
  );
}
const s = StyleSheet.create({
  title: {
    fontSize: 32,
    fontWeight: "800",
    color: "#203e2e",
    marginVertical: 18,
    letterSpacing: -1,
  },
  label: { fontSize: 15, fontWeight: "600", color: "#15211D", marginBottom: 8 },
  body: { fontSize: 14, lineHeight: 22, color: "#65765f", marginBottom: 18 },
  card: {
    backgroundColor: "white",
    padding: 20,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: "#e0e6d9",
    marginBottom: 20,
  },
  input: {
    borderWidth: 1,
    borderColor: "#d7dfce",
    borderRadius: 8,
    padding: 14,
    color: "#203e2e",
    fontSize: 16,
    marginBottom: 16,
    minHeight: 50,
  },
  button: {
    backgroundColor: "#15211D",
    borderRadius: 8,
    padding: 15,
    alignItems: "center",
    marginBottom: 12,
  },
  buttonText: { color: "white", fontSize: 14, fontWeight: "700" },
  secondary: { backgroundColor: "#eaf0e3" },
  secondaryText: { color: "#15211D" },
  error: {
    backgroundColor: "#fff0eb",
    padding: 14,
    borderRadius: 8,
    color: "#963a26",
    marginBottom: 16,
  },
  key: {
    color: "#203e2e",
    padding: 12,
    marginBottom: 18,
    backgroundColor: "#edf3e5",
    fontSize: 16,
  },
});
